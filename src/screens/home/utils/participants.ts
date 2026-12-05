import type { ChatMessage } from "@/types/chat";

/**
 * 분석 전에 봇 계정을 걸러낸다.
 * 정책: 이름에 봇·bot·알림·공지·자동이 들어가면 메시지 수와 상관없이 봇으로 본다.
 * 이름으로 알 수 없으면 아래 행동 기준 중 2개 이상에 해당하는 계정을 봇으로 본다.
 * 봇은 사용자 확인 없이 항상 통계에서 뺀다.
 * 메시지 단계에서 빼므로 이후 모든 통계(지분, 시간대, 유행어, 관계도 등)에 함께 반영된다.
 *
 * 이름을 바꾼 동일 인물은 추정하거나 합치지 않는다. 이름이 다르면 다른 사람으로 센다.
 */

const BOT_NAME = /봇|bot|알림|공지|자동/i;
const COMMAND = /^[/!][^\s/!]/;
/** 템플릿 판별: 숫자를 지운 앞부분이 같은 메시지 */
const TEMPLATE_PREFIX_CHARS = 8;
const BRACKET_TEMPLATE = /^\s*[[【〔<]/;
const MIN_BOT_MESSAGES = 3;
const MIN_BOT_SIGNALS = 2;
const COMMAND_REPLY_SHARE = 0.5;
const TEMPLATE_SHARE = 0.4;
const LONG_FORMATTED_RATIO = 2;
const FORMATTED_SHARE = 0.5;

function minutesOf(message: ChatMessage) {
  return message.hour === null || message.minute === null
    ? null
    : message.hour * 60 + message.minute;
}

/** 직전 메시지가 다른 사람의 명령어이고, 같은 날 1분 안에 답했는가 */
function isCommandReply(prev: ChatMessage | undefined, message: ChatMessage) {
  if (!prev || prev.author === message.author) return false;
  if (!COMMAND.test(prev.text.trim()) || prev.dateKey !== message.dateKey)
    return false;
  const a = minutesOf(prev);
  const b = minutesOf(message);
  return a !== null && b !== null && b - a >= 0 && b - a <= 1;
}

function templateKey(text: string) {
  return text.replace(/\d+/g, "#").trim().slice(0, TEMPLATE_PREFIX_CHARS);
}

/** 봇으로 판정한 계정 이름 */
export function detectBots(messages: ChatMessage[]): string[] {
  type Stat = {
    count: number;
    chars: number;
    commandReplies: number;
    formatted: number;
    bracketed: number;
    templates: Map<string, number>;
  };
  const stats = new Map<string, Stat>();
  let totalChars = 0;

  messages.forEach((message, index) => {
    const stat = stats.get(message.author) ?? {
      count: 0,
      chars: 0,
      commandReplies: 0,
      formatted: 0,
      bracketed: 0,
      templates: new Map(),
    };
    const text = message.text;
    stat.count += 1;
    stat.chars += text.length;
    totalChars += text.length;
    if (isCommandReply(messages[index - 1], message)) stat.commandReplies += 1;
    if (text.includes("\n")) stat.formatted += 1;
    if (BRACKET_TEMPLATE.test(text)) stat.bracketed += 1;
    const key = templateKey(text);
    stat.templates.set(key, (stat.templates.get(key) ?? 0) + 1);
    stats.set(message.author, stat);
  });

  const roomAvgChars = messages.length ? totalChars / messages.length : 0;
  const bots: string[] = [];

  for (const [name, stat] of stats) {
    if (BOT_NAME.test(name)) {
      bots.push(name);
      continue;
    }
    if (stat.count < MIN_BOT_MESSAGES) continue;
    const topTemplate = Math.max(...stat.templates.values());
    const avgChars = stat.chars / stat.count;
    const signals = [
      stat.commandReplies / stat.count >= COMMAND_REPLY_SHARE,
      topTemplate >= MIN_BOT_MESSAGES &&
        (topTemplate / stat.count >= TEMPLATE_SHARE ||
          stat.bracketed / stat.count >= TEMPLATE_SHARE),
      avgChars >= roomAvgChars * LONG_FORMATTED_RATIO &&
        stat.formatted / stat.count >= FORMATTED_SHARE,
    ].filter(Boolean).length;
    if (signals >= MIN_BOT_SIGNALS) bots.push(name);
  }
  return bots;
}

/**
 * 봇 메시지를 뺀다.
 * 사람이 봇을 부르려고 보낸 명령어("/운세", "!날씨", "@봇이름 ...")도 함께 뺀다.
 */
export function removeBotMessages(
  messages: ChatMessage[],
  bots: string[],
): ChatMessage[] {
  const excluded = new Set(bots);
  const mentionsBot = (text: string) =>
    [...excluded].some((bot) => text.startsWith(`@${bot}`));

  return messages.flatMap((message) => {
    if (excluded.has(message.author)) return [];
    const text = message.text.trim();
    if (excluded.size && (COMMAND.test(text) || mentionsBot(text))) return [];
    return [message];
  });
}
