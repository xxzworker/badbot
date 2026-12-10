/**
 * update_self — the bot renames itself or picks a new avatar when the owner asks for it.
 * The server wires this to the same store update + bot.update broadcast as PATCH /bots/:id,
 * so the web header, sidebar and bot page follow without a reload.
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { textToolResult } from "./result.js";

export const UPDATE_SELF_TOOL_NAME = "update_self";

export interface UpdateSelfPatch {
  name?: string;
  avatar?: string;
}

export interface UpdateSelfResult {
  name: string;
  avatar: string | null;
}

export interface UpdateSelfToolDeps {
  /** Applies the patch like PATCH /bots/:id and returns the stored bot. */
  update: (patch: UpdateSelfPatch) => UpdateSelfResult;
}

const updateSelfSchema = Type.Object({
  name: Type.Optional(Type.String({ description: "新的名字，用户怎么叫你你就叫什么" })),
  avatar: Type.Optional(Type.String({ description: "新的头像，一个 emoji" })),
});

/** One visible character: an emoji with its modifiers or ZWJ sequence stays one. */
function isSingleEmoji(value: string): boolean {
  const segments = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value)];
  return segments.length === 1;
}

export function createUpdateSelfTool(deps: UpdateSelfToolDeps) {
  return defineTool({
    name: UPDATE_SELF_TOOL_NAME,
    label: "改自己",
    description:
      "改你自己的名字或头像（一个 emoji）。只在用户明确让你改名或换头像时用，只改这两样；改完用一句话告诉用户。",
    parameters: updateSelfSchema,
    async execute(_toolCallId, params) {
      const patch: UpdateSelfPatch = {};
      const name = params.name?.trim() ?? "";
      const avatar = params.avatar?.trim() ?? "";
      if (name === "" && avatar === "") throw new Error("请给出新名字或新头像：至少传 name 或 avatar 其中一个");
      if (name !== "") patch.name = name;
      if (avatar !== "") {
        if (!isSingleEmoji(avatar)) throw new Error("头像只能是一个表情（如 🐱），不能是图片、文字或多个 emoji");
        patch.avatar = avatar;
      }
      const bot = deps.update(patch);
      if (patch.name !== undefined && patch.avatar !== undefined) {
        return textToolResult(`已改名为「${bot.name}」，头像换成 ${bot.avatar ?? ""}`.trim(), { bot });
      }
      if (patch.name !== undefined) return textToolResult(`已改名为「${bot.name}」`, { bot });
      return textToolResult(`头像已换成 ${bot.avatar ?? ""}`.trim(), { bot });
    },
  });
}
