import type { BotId, ClientRequest, MessageId, ReactionEmoji, RoomId } from "@pibot/protocol";

export type ReactRequest = Extract<ClientRequest, { type: "message.react" }>;

/**
 * Builds the request behind one reaction click. The room wins when both ids are present, since
 * the open room view is what the user is looking at.
 */
export function reactRequest(
  scope: { botId?: BotId | null; roomId?: RoomId | null },
  messageId: MessageId,
  emoji: ReactionEmoji,
): ReactRequest | undefined {
  if (scope.roomId) return { type: "message.react", roomId: scope.roomId, messageId, emoji };
  if (scope.botId) return { type: "message.react", botId: scope.botId, messageId, emoji };
  return undefined;
}
