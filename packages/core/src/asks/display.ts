/**
 * How ask_bot shows up in the chat (a synthetic bubble), not how the question is routed.
 * Routing stays in runtime.ts.
 */

/**
 * The synthesized "we asked the peer" bubble. Live events and history build it with the same id,
 * and the prefix is also the only direction marker ChatMessage carries (the protocol has no
 * direction field): `assistant` + `fromBotId` = this bot asked that bot, not that it answered.
 */
export const ASK_OUT_BUBBLE_PREFIX = "ask-out:";

export function askOutBubbleId(toolCallId: string): string {
  return `${ASK_OUT_BUBBLE_PREFIX}${toolCallId}`;
}

export function isAskOutBubbleId(id: string): boolean {
  return id.startsWith(ASK_OUT_BUBBLE_PREFIX);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** `bot` and `message` from an ask_bot tool call; undefined when either is missing. */
export function askBotArgsFrom(args: unknown): { bot: string; message: string } | undefined {
  const record = asRecord(args);
  const bot = record?.["bot"];
  const message = record?.["message"];
  if (typeof bot !== "string" || typeof message !== "string") return undefined;
  const botId = bot.trim();
  const text = message.trim();
  if (botId === "" || text === "") return undefined;
  return { bot: botId, message: text };
}
