import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { textToolResult } from "./result.js";

export const MESSAGE_USER_TOOL_NAME = "message_user";
export const MESSAGE_USER_MAX_CHARS = 600;
export const MESSAGE_USER_BUBBLE_PREFIX = "say:";

const messageUserSchema = Type.Object({
  text: Type.String({ description: "现在要让用户看到的一两句话" }),
});

export function messageUserBubbleId(toolCallId: string): string {
  return `${MESSAGE_USER_BUBBLE_PREFIX}${toolCallId}`;
}

export function isMessageUserBubbleId(id: string): boolean {
  return id.startsWith(MESSAGE_USER_BUBBLE_PREFIX);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Read and normalize a transcript/live tool-call argument without throwing. */
export function messageUserTextFromArgs(args: unknown): string | undefined {
  const value = asRecord(args)?.["text"];
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text === "" || text.length > MESSAGE_USER_MAX_CHARS ? undefined : text;
}

/** A direct-chat tool that is rendered as a synthetic assistant bubble by the event mapper. */
export function createMessageUserTool() {
  return defineTool({
    name: MESSAGE_USER_TOOL_NAME,
    label: "即时汇报",
    description:
      "给用户即时发送一两句话，只到私聊。开场那句写在正文里就不用再发；几件事分开说，同一件事别切碎；不要用它代替最后的正常回复。",
    parameters: messageUserSchema,
    async execute(_toolCallId, params) {
      const text = params.text.trim();
      if (text === "") throw new Error("内容不能为空");
      if (text.length > MESSAGE_USER_MAX_CHARS) {
        throw new Error("太长了，请拆成几条分开发。");
      }
      return textToolResult("已发送");
    },
  });
}
