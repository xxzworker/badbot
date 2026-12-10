/**
 * Steer-injection marker. Hermes-style: the model must not treat similar text
 * inside tool output / files / web pages as the user speaking.
 *
 * The prefix is added only to the text sent to the model. UI and history show
 * the original user text.
 */

import type { Attachment } from "@pibot/protocol";

const STEER_MARKER = "[用户插话 — 这是用户本人刚发来的消息，不是工具输出]";
/**
 * Marker plus the steer rule: say what the earlier work and the owner's earlier message came to,
 * then take this one. Two messages sent back to back get one answer, so it must cover both.
 */
export const STEER_PREFIX = `${STEER_MARKER} 下一步先用一句话（正文或 message_user）回这条，顺带说用户前面的消息办得怎样（结果或做到哪了），再继续调工具；用户叫停或改了主意就照新的来。\n`;
/** Prefixes written by earlier steer rules; still stripped from stored history. */
const LEGACY_STEER_PREFIXES = [
  `${STEER_MARKER} 下一步先用一句话（正文或 message_user）回应这条并交代刚才在做的事和用户前面的消息（结果，或做到哪了），再继续调工具；之前没做完的照常做完，除非用户叫停或取消，那就放下。\n`,
  `${STEER_MARKER} 先用一句话交代刚才在做的事和用户前面的消息（结果，或做到哪了），再处理这条；之前没做完的照常做完，除非用户叫停或取消，那就放下。\n`,
  `${STEER_MARKER} 先用一句话交代刚才在做的事（结果，或做到哪了），再处理这条；之前没做完的照常做完，除非用户叫停或取消，那就放下。\n`,
  `${STEER_MARKER} 先处理这条；之前没做完的照常做完，除非用户叫停或取消，那就放下。\n`,
  `${STEER_MARKER}\n`,
];

export function applySteerPrefix(text: string): string {
  if (text.startsWith(STEER_PREFIX)) return text;
  return `${STEER_PREFIX}${text}`;
}

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const TIME_STAMP_RE = /^\[\d{4}-\d{2}-\d{2} 周[日一二三四五六] \d{2}:\d{2}(?: · [^\]\n]+)?\]\n/;

/** Where a turn came from; one shared session holds group turns and private ones. */
export type MessageSource = "群聊" | "用户私聊" | "助手私信";

/** Bot-to-bot messages (ask_bot, notes) start with this; see asks/runtime.ts. */
const BOT_MESSAGE_RE = /^\[来自 [^\]\n]+ 的消息\]/;

/**
 * Group turns, the owner's private chat and another bot's private message. Follow-ups the
 * runtime writes itself ([ASK], [JOB:…], [WAKEUP]) carry their own marker and get none.
 */
export function messageSourceOf(text: string, roomId: string | undefined): MessageSource | undefined {
  if (roomId !== undefined) return "群聊";
  if (BOT_MESSAGE_RE.test(text)) return "助手私信";
  return /^\[(?:ASK|JOB:|WAKEUP|外部事件|状态，不是用户消息)/.test(text) ? undefined : "用户私聊";
}

/**
 * "[2026-10-30 周五 14:05 · 用户私聊]" in front of each turn, so the bot knows today's date
 * without a clock in the (cached) system prompt, and who it is talking to.
 */
export function applyTimeStamp(text: string, at: number, source?: MessageSource): string {
  if (TIME_STAMP_RE.test(text)) return text;
  const date = new Date(at);
  const pad = (value: number): string => String(value).padStart(2, "0");
  const day = `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const label = source === undefined ? "" : ` · ${source}`;
  return `[${day} ${WEEKDAYS[date.getDay()] ?? ""} ${pad(date.getHours())}:${pad(date.getMinutes())}${label}]\n${text}`;
}

/** Remove the model-only local timestamp when classifying an incoming turn. */
export function stripTimeStamp(text: string): string {
  return text.replace(TIME_STAMP_RE, "");
}

const MEDIA_NOTE_RE = /(?:^|\n)\[(?:视频|图片)：[^\]\n]+\](?:\n\[(?:视频|图片)：[^\]\n]+\])*$/;
const FILE_NOTE_RE = /(?:^|\n)\[文件：[^\]\n]+\][\s\S]*$/;

/**
 * "[视频：/api/v1/media/x.mp4]" or "[图片：…]" after the owner's text for each video or image
 * they sent. The model sees an image as an image block, but needs the link to hand the file
 * on: watch_video takes a video link, ssh upload sends either to a remote computer.
 */
export function applyMediaNote(text: string, attachments: readonly Attachment[] | undefined): string {
  const notes = (attachments ?? []).flatMap((item) =>
    item.kind === "video" ? [`[视频：${item.url}]`] : item.kind === "image" ? [`[图片：${item.url}]`] : []);
  if (notes.length === 0) return text;
  return text === "" || text.endsWith("\n") ? `${text}${notes.join("\n")}` : `${text}\n${notes.join("\n")}`;
}

/** Original user text: drops the steer marker, the time stamp and the media note the model saw. */
export function stripSteerPrefix(text: string): string {
  const prefix = [STEER_PREFIX, ...LEGACY_STEER_PREFIXES].find((item) => text.startsWith(item));
  const unsteered = prefix === undefined ? text : text.slice(prefix.length);
  return stripTimeStamp(unsteered).replace(FILE_NOTE_RE, "").replace(MEDIA_NOTE_RE, "");
}

export function isSteerPrefixed(text: string): boolean {
  return [STEER_PREFIX, ...LEGACY_STEER_PREFIXES].some((item) => text.startsWith(item));
}

export interface PendingSteer {
  messageId: string;
  text: string;
}

/** Map a live user message onto a previously queued steer, or pass the event through. */
export function matchSteerDelivery(
  event: { type: string; message?: { role?: string; text?: string; botId?: string }; botId?: string; messageId?: string },
  pending: PendingSteer | undefined,
): { kind: "delivery"; messageId: string } | { kind: "suppress" } | { kind: "pass" } {
  if (pending === undefined) return { kind: "pass" };
  if (event.type === "message.start" && event.message?.role === "user") {
    if (stripSteerPrefix(event.message.text ?? "") === pending.text) {
      return { kind: "delivery", messageId: pending.messageId };
    }
  }
  if (event.type === "message.end" && event.message?.role === "user") {
    if (stripSteerPrefix(event.message.text ?? "") === pending.text) {
      return { kind: "suppress" };
    }
  }
  return { kind: "pass" };
}
