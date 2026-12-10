import type { WebSocket } from "ws";
import type { ApprovalControllerLike, AskUserControllerLike, SecretRequestControllerLike, JobRuntimeLike } from "./contracts.js";
import type { BrowserHandoverGate } from "@pibot/core";
import type { BotView } from "@pibot/protocol";
import type { ChatHandlers, HandlerResult } from "./chat.js";
import type { ReactionHandlers } from "./reactions.js";
import type { RoomHandlers } from "./room-handlers.js";
import { describeError, isRecord, stringField } from "./errors.js";
import type { WebSocketTransport } from "./ws.js";

interface DispatchLog {
  error(fields: Record<string, unknown>, message: string): void;
}

export interface DispatchDependencies {
  log: DispatchLog;
  wsTransport: () => WebSocketTransport;
  chatHandlers: () => ChatHandlers;
  reactionHandlers: () => ReactionHandlers;
  roomHandlers: () => RoomHandlers;
  botViews: () => BotView[];
  jobRuntime?: JobRuntimeLike;
  approvalGate?: ApprovalControllerLike;
  askUserGate?: AskUserControllerLike;
  secretGate?: SecretRequestControllerLike;
  handoverGate?: Pick<BrowserHandoverGate, "resolve" | "take">;
  browserScreenReady?: () => boolean;
}

export interface FrameDispatcher {
  dispatch(raw: unknown): Promise<HandlerResult>;
  handleFrame(socket: WebSocket, payload: string): Promise<void>;
}

export function createFrameDispatcher(deps: DispatchDependencies): FrameDispatcher {
  const handlers: Record<string, (raw: Record<string, unknown>) => HandlerResult | Promise<HandlerResult>> = {
    "bots.list": () => ({ ok: true, result: { type: "bots.list", bots: deps.botViews() } }),
    "chat.history": (raw) => {
      try {
        return deps.chatHandlers().handleChatHistory(raw);
      } catch (error) {
        deps.log.error({ err: describeError(error) }, "history read failed");
        return { ok: false, code: "internal", message: "服务器内部错误，请稍后重试" };
      }
    },
    "chat.previews": () => deps.chatHandlers().handleChatPreviews(),
    "chat.send": (raw) => deps.chatHandlers().handleChatSend(raw),
    "chat.abort": (raw) => deps.chatHandlers().handleChatAbort(raw),
    "chat.reset": (raw) => deps.chatHandlers().handleChatReset(raw),
    "chat.compact": (raw) => deps.chatHandlers().handleChatCompact(raw),
    "rooms.list": () => deps.roomHandlers().handleRoomsList(),
    "room.history": (raw) => deps.roomHandlers().handleRoomHistory(raw),
    "room.send": (raw) => deps.roomHandlers().handleRoomSend(raw),
    "room.abort": (raw) => deps.roomHandlers().handleRoomAbort(raw),
    "message.react": (raw) => deps.reactionHandlers().handleMessageReact(raw),
    "job.stop": (raw) => {
      if (deps.jobRuntime !== undefined) {
        const jobId = stringField(raw, "jobId");
        if (jobId === undefined) return { ok: false, code: "bad_request", message: "job.stop 需要 jobId" };
        if (!deps.jobRuntime.stop(jobId, "由主人手动停止，不要重启")) return { ok: false, code: "not_found", message: "任务不存在或已经结束" };
      }
      return { ok: true, result: { type: "ack" } };
    },
    "approval.respond": (raw) => {
      if (deps.approvalGate === undefined) return { ok: false, code: "not_found", message: "没有待处理的审批" };
      const approvalId = stringField(raw, "approvalId");
      const decision = raw["decision"];
      if (approvalId === undefined || (decision !== "allow" && decision !== "allow-chat" && decision !== "deny")) return { ok: false, code: "bad_request", message: "approval.respond 需要 approvalId 与 decision" };
      if (!deps.approvalGate.resolve(approvalId, decision)) return { ok: false, code: "not_found", message: "审批不存在或已经处理" };
      return { ok: true, result: { type: "ack" } };
    },
    "ask.respond": (raw) => {
      if (deps.askUserGate === undefined) return { ok: false, code: "not_found", message: "没有待处理的问题" };
      const askId = stringField(raw, "askId");
      const answer = stringField(raw, "answer");
      if (askId === undefined || answer === undefined) return { ok: false, code: "bad_request", message: "ask.respond 需要 askId 与 answer" };
      if (!deps.askUserGate.resolve(askId, answer)) return { ok: false, code: "not_found", message: "问题不存在、已经回答，或答案无效" };
      return { ok: true, result: { type: "ack" } };
    },
    "browser.take": async () => {
      if (deps.browserScreenReady?.() !== true || deps.handoverGate === undefined) return { ok: false, code: "not_found", message: "现在没有浏览器画面" };
      await deps.handoverGate.take();
      return { ok: true, result: { type: "ack" } };
    },
    "browser.handover.respond": (raw) => {
      const handoverId = stringField(raw, "handoverId");
      const decision = raw["decision"];
      if (handoverId === undefined || (decision !== "returned" && decision !== "cancelled")) {
        return { ok: false, code: "bad_request", message: "browser.handover.respond 需要 handoverId 与 decision" };
      }
      if (deps.handoverGate?.resolve(handoverId, decision) !== true) return { ok: false, code: "not_found", message: "这次接手已经结束" };
      return { ok: true, result: { type: "ack" } };
    },
    "secret.respond": async (raw) => {
      if (deps.secretGate === undefined) return { ok: false, code: "not_found", message: "没有待处理的密钥请求" };
      const secretId = stringField(raw, "secretId");
      if (secretId === undefined) return { ok: false, code: "bad_request", message: "secret.respond 需要 secretId" };
      const decisionRaw = raw["decision"];
      const decision = decisionRaw === "cancelled" ? "cancelled" : "provided";
      const secretValue = stringField(raw, "value");
      if (decision === "provided" && (secretValue === undefined || secretValue.trim() === "")) return { ok: false, code: "bad_request", message: "提供密钥时 value 不能为空" };
      const resolved = await deps.secretGate.resolve(secretId, { decision, ...(secretValue !== undefined ? { value: secretValue } : {}) });
      if (!resolved) return { ok: false, code: "not_found", message: "密钥请求不存在、已经处理，或已被取消" };
      return { ok: true, result: { type: "ack" } };
    },
  };
  const dispatch = async (raw: unknown): Promise<HandlerResult> => {
    if (!isRecord(raw)) return { ok: false, code: "bad_request", message: "请求格式不正确" };
    const type = stringField(raw, "type");
    const handler = type === undefined || !Object.hasOwn(handlers, type) ? undefined : handlers[type];
    if (handler === undefined) return { ok: false, code: "unknown_request", message: `未知请求：${type ?? "(missing type)"}` };
    return await handler(raw);
  };
  const handleFrame = async (socket: WebSocket, payload: string): Promise<void> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      deps.wsTransport().send(socket, { kind: "res", id: "", ok: false, error: { code: "bad_request", message: "不是合法 JSON" } });
      return;
    }
    const frameId = isRecord(parsed) ? stringField(parsed, "id") : undefined;
    if (!isRecord(parsed) || frameId === undefined || !("req" in parsed)) {
      deps.wsTransport().send(socket, { kind: "res", id: frameId ?? "", ok: false, error: { code: "bad_request", message: "请求帧需要 id 与 req" } });
      return;
    }
    try {
      const result = await dispatch(parsed["req"]);
      if (result.ok) deps.wsTransport().send(socket, { kind: "res", id: frameId, ok: true, result: result.result });
      else deps.wsTransport().send(socket, { kind: "res", id: frameId, ok: false, error: { code: result.code, message: result.message } });
    } catch (error) {
      deps.log.error({ err: describeError(error) }, "request failed");
      deps.wsTransport().send(socket, { kind: "res", id: frameId, ok: false, error: { code: "internal", message: "服务器内部错误，请稍后重试" } });
    }
  };
  return { dispatch, handleFrame };
}

