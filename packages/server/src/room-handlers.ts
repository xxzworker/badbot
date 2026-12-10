import { historyBefore } from "./history-cursor.js";
import type { Attachment } from "@pibot/protocol";
import type { ReactionsRepoLike, RoomHostLike } from "./contracts.js";
import { isRecord, numberField, stringField } from "./errors.js";
import { roomFailure } from "./routes-rooms.js";
import type { HandlerResult } from "./chat.js";
import { openCards, withCardState, type CardGates } from "./card-history.js";

export interface RoomHandlerDependencies extends CardGates {
  rooms?: RoomHostLike;
  reactions?: ReactionsRepoLike;
}

export interface RoomHandlers {
  handleRoomsList(): HandlerResult;
  handleRoomHistory(request: Record<string, unknown>): HandlerResult;
  handleRoomSend(request: Record<string, unknown>): Promise<HandlerResult>;
  handleRoomAbort(request: Record<string, unknown>): Promise<HandlerResult>;
}

const MAX_ROOM_MESSAGE_CHARS = 100_000;

export function createRoomHandlers(deps: RoomHandlerDependencies): RoomHandlers {
  function parseAttachments(raw: unknown): Attachment[] | undefined {
    if (raw === undefined || !Array.isArray(raw)) return undefined;
    const attachments: Attachment[] = [];
    for (const item of raw.slice(0, 16)) {
      if (!isRecord(item)) continue;
      const kind = item["kind"];
      const url = item["url"];
      if ((kind !== "image" && kind !== "video" && kind !== "file" && kind !== "audio") || typeof url !== "string") continue;
      const attachment: Attachment = { kind, url };
      const name = item["name"];
      const mimeType = item["mimeType"];
      const size = item["size"];
      if (typeof name === "string") attachment.name = name;
      if (typeof mimeType === "string") attachment.mimeType = mimeType;
      if (typeof size === "number" && Number.isFinite(size) && size >= 0) attachment.size = size;
      attachments.push(attachment);
    }
    return attachments;
  }

  function handleRoomsList(): HandlerResult {
    if (deps.rooms === undefined) {
      return { ok: true, result: { type: "rooms.list", rooms: [] } };
    }
    return { ok: true, result: { type: "rooms.list", rooms: deps.rooms.listViews() } };
  }

  function handleRoomHistory(request: Record<string, unknown>): HandlerResult {
    const roomId = stringField(request, "roomId");
    if (roomId === undefined) {
      return { ok: false, code: "bad_request", message: "room.history 需要 roomId" };
    }
    if (deps.rooms === undefined) {
      return { ok: false, code: "not_found", message: `未知群聊：${roomId}` };
    }
    try {
      const before = historyBefore(request["before"]);
      const limit = numberField(request, "limit");
      const page = deps.rooms.history(roomId, {
        ...(before !== undefined ? { before } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      const messages =
        deps.reactions === undefined ? page.messages : deps.reactions.attach(page.messages, { roomId });
      const cards = before === undefined ? openCards(deps, { roomId }) : [];
      return {
        ok: true,
        result: {
          type: "room.history",
          messages,
          tools: withCardState(page.tools, deps, true),
          hasMore: page.hasMore,
          // Always on the newest page, even empty: the client drops a card settled while it was away.
          ...(before === undefined ? { cards } : {}),
        },
      };
    } catch (error) {
      const failure = roomFailure(error);
      return { ok: false, code: failure.code, message: failure.message };
    }
  }

  async function handleRoomSend(request: Record<string, unknown>): Promise<HandlerResult> {
    const roomId = stringField(request, "roomId");
    const text = stringField(request, "text");
    if (roomId === undefined || text === undefined) {
      return { ok: false, code: "bad_request", message: "room.send 需要 roomId 与 text" };
    }
    if (text.length > MAX_ROOM_MESSAGE_CHARS) {
      return { ok: false, code: "payload_too_large", message: `消息不能超过 ${String(MAX_ROOM_MESSAGE_CHARS)} 个字符` };
    }
    const attachments = parseAttachments(request["attachments"]);
    // Same rule as core's postFromBot: an empty line is fine next to an attachment, alone it is noise.
    if (text.trim() === "" && (attachments === undefined || attachments.length === 0)) {
      return { ok: false, code: "bad_request", message: "内容不能为空" };
    }
    if (deps.rooms === undefined) {
      return { ok: false, code: "not_found", message: `未知群聊：${roomId}` };
    }
    const clientId = stringField(request, "clientId");
    try {
      await deps.rooms.post({
        roomId,
        text,
        ...(clientId !== undefined ? { clientId } : {}),
        ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
      });
      // The owner wrote in the group instead of answering: its approvals expire and its open
      // questions are void, as in a private chat. Its secret cards keep waiting for the key.
      deps.approvalGate?.skipRoom?.(roomId);
      deps.askUserGate?.skipRoom?.(roomId);
      return { ok: true, result: { type: "ack" } };
    } catch (error) {
      const failure = roomFailure(error);
      return { ok: false, code: failure.code, message: failure.message };
    }
  }

  async function handleRoomAbort(request: Record<string, unknown>): Promise<HandlerResult> {
    const roomId = stringField(request, "roomId");
    if (roomId === undefined) {
      return { ok: false, code: "bad_request", message: "room.abort 需要 roomId" };
    }
    if (deps.rooms === undefined) {
      return { ok: false, code: "not_found", message: `未知群聊：${roomId}` };
    }
    try {
      await deps.rooms.abort(roomId);
      return { ok: true, result: { type: "ack" } };
    } catch (error) {
      const failure = roomFailure(error);
      return { ok: false, code: failure.code, message: failure.message };
    }
  }

  return { handleRoomsList, handleRoomHistory, handleRoomSend, handleRoomAbort };
}
