import type { Attachment, BotView } from "@pibot/protocol";
import type { ChatMessage } from "../types.js";
import type { ChatRow } from "./chatView.js";

const BOT_INBOUND_PREFIX = /^\[来自 ([^\]\n]+) 的消息\]\s*/;
const ASK_FOLLOWUP_PREFIX = "[ASK] ";
const ASK_OUT_PREFIX = "ask-out:";
const SAY_PREFIX = "say:";
/** asks/runtime.ts acknowledges a question with this line; keep in step with it. */
const ASK_ACK_NOTICE = /^已发给 .+，等它回复$/;
/** Never-silent fallback used to dump the successful ask body as a system note; the thread already has it. */
const ASK_SUCCESS_REPLY_DUMP = /^.+? 回复了你的问题「[^」]*」：/;

/**
 * Which way a bot-to-bot row reads. Core stamps `fromBotId` on every bot message, live and in
 * history; an `ask-out:` id means this bot sent it (the peer did not answer yet), anything else
 * reads as the peer speaking.
 */
export type BotMessageDirection = "ask-out" | "peer";

export function botMessageDirection(message: ChatMessage): BotMessageDirection | undefined {
  const peer = message.fromBotId;
  if (peer === undefined || peer === "") return undefined;
  return isAskOut(message.id) ? "ask-out" : "peer";
}

export type ThreadSpeaker = "self" | "peer";

export interface BotThreadItem {
  id: string;
  speaker: ThreadSpeaker;
  text: string;
  attachments?: Attachment[];
  createdAt: number;
}

export interface BotThread {
  id: string;
  peerKey: string;
  peerName: string;
  peerBotId?: string;
  items: BotThreadItem[];
  pending?: boolean;
}

export type DisplayRow =
  | { kind: "message"; message: ChatMessage; tools: ChatRow["tools"] }
  | { kind: "thread"; thread: BotThread };

function isAskOut(id: string): boolean {
  return id.startsWith(ASK_OUT_PREFIX);
}

function isSay(id: string): boolean {
  return id.startsWith(SAY_PREFIX);
}

function isAskText(text: string): boolean {
  return text.startsWith(ASK_FOLLOWUP_PREFIX) || text.startsWith("[ASK]");
}

export function stripBotThreadWrappers(text: string): string {
  const inbound = BOT_INBOUND_PREFIX.exec(text);
  if (inbound !== null) return text.slice(inbound[0].length);
  if (!isAskText(text)) return text;
  const body = text.startsWith(ASK_FOLLOWUP_PREFIX)
    ? text.slice(ASK_FOLLOWUP_PREFIX.length)
    : text.slice("[ASK]".length).trimStart();
  const reply = /^(.+?) 回复了你的问题「([^」]*)」：\n?/.exec(body);
  if (reply !== null) return body.slice(reply[0].length);
  return body;
}

function resolveBot(bots: readonly BotView[], key: string): BotView | undefined {
  return bots.find((bot) => bot.id === key || bot.name === key);
}

/** Core stamps fromBotId on every bot-to-bot message, live and in history. */
function peerFromMessage(
  message: ChatMessage,
  bots: readonly BotView[],
): { key: string; name: string; botId?: string } {
  const key = message.fromBotId;
  if (key === undefined || key === "") return { key: "对方", name: "对方" };
  const bot = resolveBot(bots, key);
  return { key: bot?.id ?? key, name: bot?.name ?? key, botId: bot?.id ?? key };
}

function isPeerInbound(message: ChatMessage): boolean {
  if (message.role !== "user") return false;
  if (isAskText(message.text)) return false;
  return message.origin === "bot";
}

function isThreadSeed(message: ChatMessage): boolean {
  return botMessageDirection(message) !== undefined;
}

/** The "已发给 X，等它回复" ack belongs to the exchange it announces, so it must not split it. */
function isAskAck(message: ChatMessage): boolean {
  return message.role === "system" && ASK_ACK_NOTICE.test(message.text.trim());
}

function isAskReplyDump(message: ChatMessage): boolean {
  return message.role === "system" && ASK_SUCCESS_REPLY_DUMP.test(message.text.trim());
}

function canAbsorb(message: ChatMessage): boolean {
  if (message.role !== "assistant") return false;
  if (message.origin === "wakeup" || message.origin === "job" || message.origin === "bot") return false;
  if (isSay(message.id) || isAskOut(message.id)) return false;
  return true;
}

function speakerOf(message: ChatMessage): ThreadSpeaker {
  if (botMessageDirection(message) === "ask-out") return "self";
  return message.role === "user" ? "peer" : "self";
}

export function groupBotThreads(
  rows: readonly ChatRow[],
  bots: readonly BotView[],
): DisplayRow[] {
  const out: DisplayRow[] = [];
  let group: {
    peer: { key: string; name: string; botId?: string };
    items: BotThreadItem[];
    absorbSelf: boolean;
    awaitingReply: boolean;
  } | null = null;

  const flush = (): void => {
    if (group === null || group.items.length === 0) return;
    const first = group.items[0]!;
    const thread: BotThread = {
      id: `thread:${group.peer.key}:${first.id}`,
      peerKey: group.peer.key,
      peerName: group.peer.name,
      items: group.items,
      ...(group.peer.botId !== undefined ? { peerBotId: group.peer.botId } : {}),
      ...(group.awaitingReply ? { pending: true } : {}),
    };
    out.push({ kind: "thread", thread });
    group = null;
  };

  for (const row of rows) {
    const message = row.message;
    if (message.role === "system") {
      // Inside a bot exchange the ack only repeats what the thread row already shows (and its
      // pending dot), so dropping it keeps the question and the reply in one thread.
      if (group !== null && isAskAck(message)) continue;
      if (isAskReplyDump(message)) continue;
      flush();
      out.push({ kind: "message", message, tools: row.tools });
      continue;
    }
    if (isThreadSeed(message)) {
      const peer = peerFromMessage(message, bots);
      if (group !== null && group.peer.key !== peer.key) flush();
      if (group === null) group = { peer, items: [], absorbSelf: false, awaitingReply: false };
      group.items.push({
        id: message.id,
        speaker: speakerOf(message),
        text: stripBotThreadWrappers(message.text),
        ...(message.attachments === undefined ? {} : { attachments: message.attachments }),
        createdAt: message.createdAt,
      });
      group.absorbSelf = isPeerInbound(message);
      group.awaitingReply = isAskOut(message.id);
      continue;
    }
    if (group !== null && group.absorbSelf && canAbsorb(message)) {
      group.items.push({
        id: message.id,
        speaker: "self",
        text: stripBotThreadWrappers(message.text),
        ...(message.attachments === undefined ? {} : { attachments: message.attachments }),
        createdAt: message.createdAt,
      });
      group.absorbSelf = false;
      group.awaitingReply = false;
      continue;
    }
    flush();
    out.push({ kind: "message", message, tools: row.tools });
  }
  flush();
  return settleThreadPending(out);
}

function withoutPending(thread: BotThread): BotThread {
  const next: BotThread = {
    id: thread.id,
    peerKey: thread.peerKey,
    peerName: thread.peerName,
    items: thread.items,
  };
  if (thread.peerBotId !== undefined) next.peerBotId = thread.peerBotId;
  return next;
}

/**
 * A wrap only waits while it is the latest exchange with that peer. Older wraps stay in the
 * timeline; opening any wrap still loads the full conversation via conversationWithPeer.
 */
function settleThreadPending(rows: DisplayRow[]): DisplayRow[] {
  const lastByPeer = new Map<string, number>();
  rows.forEach((row, index) => {
    if (row.kind === "thread") lastByPeer.set(row.thread.peerKey, index);
  });
  return rows.map((row, index) => {
    if (row.kind !== "thread" || row.thread.pending !== true) return row;
    if (lastByPeer.get(row.thread.peerKey) === index) return row;
    return { kind: "thread", thread: withoutPending(row.thread) };
  });
}

/** Every line this bot exchanged with one peer, in time order. Used when a wrap is opened. */
export function conversationWithPeer(
  rows: readonly DisplayRow[],
  peerKey: string,
): BotThread | undefined {
  const threads: BotThread[] = [];
  for (const row of rows) {
    if (row.kind === "thread" && row.thread.peerKey === peerKey) threads.push(row.thread);
  }
  const first = threads[0];
  if (first === undefined) return undefined;
  const last = threads[threads.length - 1]!;
  return {
    ...withoutPending(first),
    items: threads.flatMap((thread) => thread.items),
    ...(last.pending === true ? { pending: true } : {}),
  };
}

/**
 * Last line the owner would recognize. Bot-to-bot exchanges stay inside their thread row, so the
 * sidebar never paraphrases someone else's conversation.
 */
export function lastVisibleMessage(messages: readonly ChatMessage[]): ChatMessage | undefined {
  const rows = groupBotThreads(
    messages.map((message) => ({ message, tools: [] })),
    [],
  );
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    // A group's tool step is an assistant row with no text of its own: it is not a "last message".
    if (row !== undefined && row.kind === "message" && !isEmptyStepRow(row.message)) return row.message;
  }
  return undefined;
}

function isEmptyStepRow(message: ChatMessage): boolean {
  return message.role === "assistant" && message.text === "" && (message.attachments?.length ?? 0) === 0;
}

export function displayRowKey(row: DisplayRow): string {
  return row.kind === "thread" ? row.thread.id : row.message.clientId ?? row.message.id;
}
