import { stringEnum } from "../tool-schema.js";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { REACTION_EMOJIS, type MessageReaction, type ServerEvent } from "@pibot/protocol";
import { Type } from "typebox";
import { roomTurnFor } from "../rooms/turn-context.js";
import { botReactionUserId, type ReactionTarget } from "../store/reactions-repo.js";
import { textToolResult } from "./result.js";

export const REACT_TOOL_NAME = "react";

export const REACT_NO_TARGET_TEXT = "这一轮没有可以回表情的消息。";

const reactSchema = Type.Object({
  emoji: stringEnum(REACTION_EMOJIS, { description: "回在对方消息上的表情" }),
});

export interface ReactToolDeps {
  botId: string;
  /** Direct chat: the owner message this run answers (BotSession.replyTarget). */
  chatTarget: () => { messageId: string; liveId: string } | undefined;
  /** Room turn: the message this member is replying to (RoomRuntime.replyTarget). */
  roomTarget: (roomId: string) => string | undefined;
  reactions: { add(target: ReactionTarget, emoji: string, userId: string): MessageReaction[] };
  /** Tells open tabs the message's reactions changed. */
  emit: (event: ServerEvent) => void;
}

/** React to the message that triggered this turn instead of writing a reply. */
export function createReactTool(deps: ReactToolDeps) {
  return defineTool({
    name: REACT_TOOL_NAME,
    label: "回表情",
    description:
      "在触发这一轮的那条消息上回一个表情。谢了或同意用 👍 或 ❤️，好笑用 😂；一条消息只回一个，重复回不会取消。需要回答、给结果或长任务开头那句确认时不能拿表情代替；正式、紧张或对方不高兴时别回。",
    parameters: reactSchema,
    async execute(_toolCallId, params) {
      const target = replyTarget(deps);
      if (target === undefined) return textToolResult(REACT_NO_TARGET_TEXT);
      const reactions = deps.reactions.add(target, params.emoji, botReactionUserId(deps.botId));
      const { messageId, liveId, ...scope } = target;
      for (const id of new Set([messageId, liveId ?? messageId])) {
        deps.emit({ type: "message.reactions", ...scope, messageId: id, reactions });
      }
      return textToolResult(`已回 ${params.emoji}`);
    },
  });
}

/** The stored id of the message being answered, plus the live id an open tab may still use. */
function replyTarget(
  deps: ReactToolDeps,
): (({ botId: string } | { roomId: string }) & { messageId: string; liveId?: string }) | undefined {
  const roomId = roomTurnFor(deps.botId);
  if (roomId !== undefined) {
    const messageId = deps.roomTarget(roomId);
    return messageId === undefined ? undefined : { roomId, messageId };
  }
  const chat = deps.chatTarget();
  return chat === undefined ? undefined : { botId: deps.botId, messageId: chat.messageId, liveId: chat.liveId };
}
