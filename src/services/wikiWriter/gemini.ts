import { z } from "zod";

import type { PreferredModel } from "@/services/wikiWriter/wikiWriter.schema";

/**
 * Gemini REST API(generateContent) 호출.
 * SDK 없이 fetch로 호출해 의존성을 늘리지 않고, 응답은 Zod로 검증한다.
 * 서버 전용: LLMAPI_KEY를 읽는다.
 */

const DEFAULT_API_BASE =
  "https://generativelanguage.googleapis.com/v1beta/models";

/**
 * generateContent를 보낼 주소. 비우면 Google Gemini API로 직접 보낸다.
 * 같은 요청 형식을 중계하는 게이트웨이(예: BAZE의 /v1/gateway/gemini/v1beta/models)를 쓰려면
 * LLM_API_BASE에 그 주소를, LLMAPI_KEY에 그 게이트웨이의 키를 넣는다.
 */
export function llmApiBase() {
  return (process.env.LLM_API_BASE?.trim() || DEFAULT_API_BASE).replace(
    /\/+$/,
    "",
  );
}
/** 2026-11 기준 이 키로 안정적으로 응답한 모델. LLM_MODEL로 바꿀 수 있다. */
const DEFAULT_MODEL = "gemini-3.5-flash";
/**
 * 기본 모델이 혼잡(503)·한도 초과(429)·시간 초과일 때 한 번 더 시도할 모델. LLM_FALLBACK_MODEL로 바꿀 수 있다.
 * 2026-11 Gemini가 gemini-2.5-flash에 404를 돌려주며 이 모델을 안내했다. 이 키로 응답한 적은 아직 없다.
 * 없는 모델이어도(404) 그 모델만 빼고 기본 모델로 계속한다.
 */
const FALLBACK_MODEL = "gemini-3.8-flash";
/**
 * 시도 한 번의 제한 시간.
 * 2026-12 로컬 관측에서 성공한 묶음은 입력 약 2만 토큰·출력 1.5~5천 토큰에 22~31초가 걸렸고,
 * 비슷한 크기의 요청이 150초 동안 응답 없이 멈춘 경우가 여러 번 있었다.
 * 멈춘 요청을 일찍 끊어 CALL_DEADLINE_MS 안에 다른 모델로 한 번 더 시도할 시간을 남긴다.
 */
const ATTEMPT_TIMEOUT_MS = 70_000;
/** 한 번의 generateJson 호출(재시도 포함)에 쓸 수 있는 전체 시간. route의 maxDuration보다 짧아야 한다. */
export const CALL_DEADLINE_MS = 170_000;
/** 남은 시간이 이보다 짧으면 새로 시도해도 묶음 하나를 다 쓰기 어렵다. */
const MIN_ATTEMPT_MS = 45_000;
/** 기본 모델 → 대체 모델 → (대기) 기본 모델 → 대체 모델 */
const MAX_ATTEMPTS = 4;
const BASE_RETRY_DELAY_MS = 4_000;
const MAX_RETRY_DELAY_MS = 30_000;
/** 섹션 여러 개를 한 번에 요청하므로 넉넉히 둔다. */
const MAX_OUTPUT_TOKENS = 32_768;
const RETRYABLE_STATUS = new Set([429, 500, 503, 504]);

export class LlmError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    /** 429 응답이 알려 준 대기 시간 */
    readonly retryAfterMs?: number,
    /**
     * 일일 요청 한도를 다 썼다(무료 등급은 모델별 하루 20회).
     * 몇 시간 뒤에야 풀리므로 같은 모델을 다시 부르지 않는다.
     */
    readonly dailyQuotaExhausted = false,
    /** 모델이 없거나 이 키로 쓸 수 없다(404). 다른 모델로만 다시 시도한다. */
    readonly modelUnavailable = false,
  ) {
    super(message);
    this.name = "LlmError";
  }
}

/** 모든 모델의 일일 한도가 끝났는지. 호출하는 쪽은 남은 요청을 보내지 않는다. */
export function isDailyQuotaError(error: unknown) {
  return error instanceof LlmError && error.dailyQuotaExhausted;
}

const responseSchema = z.object({
  candidates: z
    .array(
      z.object({
        finishReason: z.string().optional(),
        content: z
          .object({
            parts: z.array(z.object({ text: z.string().optional() })),
          })
          .optional(),
      }),
    )
    .min(1),
  /** 실제로 쓴 토큰 수. 토큰 절감 효과를 로그로 확인하는 데 쓴다. */
  usageMetadata: z
    .object({
      promptTokenCount: z.number().optional(),
      candidatesTokenCount: z.number().optional(),
      thoughtsTokenCount: z.number().optional(),
      totalTokenCount: z.number().optional(),
    })
    .loose()
    .optional(),
});

const errorSchema = z.object({
  error: z.object({
    status: z.string(),
    message: z.string(),
    // google.rpc.RetryInfo: { retryDelay: "24s" }
    // google.rpc.QuotaFailure: { violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }] }
    details: z
      .array(
        z
          .object({
            retryDelay: z.string().optional(),
            violations: z
              .array(z.object({ quotaId: z.string().optional() }).loose())
              .optional(),
          })
          .loose(),
      )
      .optional(),
  }),
});

function parseRetryDelayMs(
  details: { retryDelay?: string }[] | undefined,
): number | undefined {
  const delay = details?.find((d) => d.retryDelay)?.retryDelay;
  const seconds = delay ? Number.parseFloat(delay) : Number.NaN;
  return Number.isFinite(seconds) ? Math.ceil(seconds * 1000) : undefined;
}

/** 넘은 한도 중에 하루 단위 한도가 있는지 */
function isDailyQuota(
  details: { violations?: { quotaId?: string }[] }[] | undefined,
) {
  return Boolean(
    details?.some((d) =>
      d.violations?.some((v) => v.quotaId?.includes("PerDay")),
    ),
  );
}

/** 404를 받은 모델. 서버 프로세스가 살아 있는 동안 다시 부르지 않는다. */
const unavailableModels = new Set<string>();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type GenerateJsonOptions<T> = {
  system: string;
  prompt: string;
  /** Gemini responseJsonSchema (JSON Schema) */
  jsonSchema: Record<string, unknown>;
  /** 모델 출력을 앱 경계에서 다시 검증할 schema */
  schema: z.ZodType<T>;
  /** 어느 모델을 먼저 시도할지. 묶음을 두 모델에 번갈아 배정할 때 쓴다. */
  preferredModel?: PreferredModel;
};

export function isLlmConfigured() {
  return Boolean(process.env.LLMAPI_KEY);
}

function thinkingConfig(model: string) {
  // 문체 변환 작업이라 깊은 추론보다 응답 속도를 우선한다.
  return model.startsWith("gemini-3")
    ? { thinkingLevel: "low" }
    : { thinkingBudget: 0 };
}

async function generateOnce<T>(
  model: string,
  apiKey: string,
  timeoutMs: number,
  { system, prompt, jsonSchema, schema }: GenerateJsonOptions<T>,
): Promise<T> {
  let response: Response;
  const startedAt = Date.now();
  console.info(
    `[단톡위키] Gemini 요청 시작: ${model} (timeout ${timeoutMs}ms, system ${system.length}자, prompt ${prompt.length}자)`,
  );
  try {
    response = await fetch(`${llmApiBase()}/${model}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          responseMimeType: "application/json",
          responseJsonSchema: jsonSchema,
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          thinkingConfig: thinkingConfig(model),
        },
      }),
    });
  } catch (error) {
    // Node fetch는 "fetch failed"만 보여 주고 실제 원인(DNS·TLS·연결 거부)은 cause에 담는다.
    const cause =
      error instanceof Error && error.cause ? ` (cause: ${String(error.cause)})` : "";
    console.error(
      `[단톡위키] Gemini fetch 예외: ${model} (${Date.now() - startedAt}ms)`,
      error,
    );
    // 시간 초과와 네트워크 오류는 다른 모델로 다시 시도할 수 있다.
    throw new LlmError(`${model} 요청 실패: ${String(error)}${cause}`, true);
  }

  const rawText = await response.text().catch(() => "");
  let body: unknown = null;
  try {
    body = JSON.parse(rawText);
  } catch {
    body = null;
  }
  console.info(
    `[단톡위키] Gemini 응답: ${model} HTTP ${response.status} (${Date.now() - startedAt}ms, ${rawText.length}자)`,
  );
  if (!response.ok) {
    console.error(
      `[단톡위키] Gemini 오류 본문: ${model} HTTP ${response.status}`,
      rawText.slice(0, 1000),
    );
    const parsedError = errorSchema.safeParse(body);
    // 429 메시지는 여러 줄의 한도 설명이 붙어 길어서 첫 줄만 남긴다.
    const detail = parsedError.success
      ? `${parsedError.data.error.status} ${parsedError.data.error.message.split(/\r?\n/)[0]}`
      : String(response.status);
    const details = parsedError.success
      ? parsedError.data.error.details
      : undefined;
    const daily = isDailyQuota(details);
    throw new LlmError(
      `${model} 응답 오류: ${detail}${daily ? " (일일 한도 소진)" : ""}`,
      RETRYABLE_STATUS.has(response.status) && !daily,
      parseRetryDelayMs(details),
      daily,
      response.status === 404,
    );
  }

  const parsed = responseSchema.parse(body);
  const usage = parsed.usageMetadata;
  if (usage)
    console.info(
      `[단톡위키] Gemini 토큰: ${model} 입력 ${usage.promptTokenCount ?? "?"} · 출력 ${usage.candidatesTokenCount ?? "?"} · 생각 ${usage.thoughtsTokenCount ?? 0} · 합계 ${usage.totalTokenCount ?? "?"}`,
    );
  const candidate = parsed.candidates[0];
  if (candidate.finishReason !== "STOP") {
    throw new LlmError(
      `${model} 응답이 완료되지 않았습니다: ${candidate.finishReason ?? "unknown"}`,
      false,
    );
  }
  const text = (candidate.content?.parts ?? [])
    .map((part) => part.text ?? "")
    .join("");
  return schema.parse(JSON.parse(text));
}

/**
 * JSON 출력을 요청하고 schema로 검증한다.
 * 혼잡(503)·한도 초과(429)·시간 초과면 기본 모델과 대체 모델을 번갈아 다시 시도한다.
 * 같은 모델을 다시 부르기 전에는 429가 알려 준 시간 또는 점점 늘어나는 간격만큼 기다린다.
 * 무료 등급은 모델별 분당 요청 수가 작으므로(예: 5회) 호출하는 쪽에서 동시 요청 수를 제한하고
 * preferredModel로 두 모델에 나눠 보낸다.
 */
export async function generateJson<T>(
  options: GenerateJsonOptions<T>,
): Promise<T> {
  const apiKey = process.env.LLMAPI_KEY;
  if (!apiKey) throw new LlmError("LLMAPI_KEY 환경변수가 없습니다.", false);

  const primaryFirst = [
    ...new Set([
      process.env.LLM_MODEL || DEFAULT_MODEL,
      process.env.LLM_FALLBACK_MODEL || FALLBACK_MODEL,
    ]),
  ];
  const ordered =
    options.preferredModel === "secondary"
      ? [...primaryFirst].reverse()
      : primaryFirst;
  // 모두 404였다면 설정이 바뀌었을 수 있으니 다시 시도해 본다.
  const available = ordered.filter((m) => !unavailableModels.has(m));
  const models = available.length ? available : ordered;
  const deadline = Date.now() + CALL_DEADLINE_MS;
  /** 모델별로 다음 시도 전에 기다려야 하는 시각 */
  const notBefore = new Map<string, number>();

  /** 일일 한도가 끝났거나 없는 모델(404)이라 이번 호출에서 더 부르지 않는 모델 */
  const exhausted = new Set<string>();
  const usable = () => models.filter((m) => !exhausted.has(m));

  for (let attempt = 0; ; attempt += 1) {
    const candidates = usable();
    const model = candidates[attempt % candidates.length];
    const waitMs = Math.max(0, (notBefore.get(model) ?? 0) - Date.now());
    if (waitMs > 0) await sleep(waitMs);

    const remaining = deadline - Date.now();
    try {
      return await generateOnce(
        model,
        apiKey,
        Math.min(ATTEMPT_TIMEOUT_MS, remaining),
        options,
      );
    } catch (error) {
      if (!(error instanceof LlmError)) throw error;

      if (error.dailyQuotaExhausted || error.modelUnavailable) {
        exhausted.add(model);
        if (error.modelUnavailable) unavailableModels.add(model);
        if (!usable().length) {
          console.warn(
            `[단톡위키] ${error.message} → ${error.modelUnavailable ? "쓸 수 있는 모델이 없음" : "모든 모델의 일일 한도 소진"}`,
          );
          throw error;
        }
        console.warn(`[단톡위키] ${error.message} → 다른 모델로 재시도`);
        continue;
      }
      if (!error.retryable) throw error;

      const round = Math.floor(attempt / models.length);
      const delay = Math.min(
        error.retryAfterMs ?? BASE_RETRY_DELAY_MS * 2 ** round,
        MAX_RETRY_DELAY_MS,
      );
      notBefore.set(model, Date.now() + delay);

      const nextCandidates = usable();
      const nextModel = nextCandidates[(attempt + 1) % nextCandidates.length];
      const nextWait = Math.max(
        0,
        (notBefore.get(nextModel) ?? 0) - Date.now(),
      );
      const canRetry =
        attempt + 1 < MAX_ATTEMPTS &&
        deadline - Date.now() - nextWait >= MIN_ATTEMPT_MS;

      if (!canRetry) {
        console.warn(`[단톡위키] ${error.message} → 재시도 한도에 닿아 포기`);
        throw error;
      }
      console.warn(
        `[단톡위키] ${error.message} → ${nextModel}로 재시도${nextWait ? ` (${Math.ceil(nextWait / 1000)}초 후)` : ""}`,
      );
    }
  }
}
