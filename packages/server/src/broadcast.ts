import { randomUUID } from "node:crypto";
import { DEFAULT_BRAND_NAME, type ChatMessage, type PushPayload, type ServerEvent, type ServerFrame } from "@pibot/protocol";
import { assertNever, isMessageUserBubbleId, isProactiveOrigin } from "@pibot/core";
import { describeError } from "./errors.js";
import type { PushServiceLike } from "./push.js";
import type { WebSocketTransport } from "./ws.js";

interface EventLog {
  error(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
}

export interface BroadcastDependencies {
  log: EventLog;
  onEvent?: (event: ServerEvent) => void;
  botConfig: (botId: string) => { name: string } | undefined;
  brandName?: string;
  ownerPreferencesJson?: () => string | undefined;
  pushService?: PushServiceLike;
  wsTransport: () => WebSocketTransport;
  rememberWakeups: (botId: string, wakeups: Array<{ at: number }>) => void;
  telegram: () => { handleServerEvent(event: ServerEvent): void } | undefined;
  feishu: () => { handleServerEvent(event: ServerEvent): void } | undefined;
}

function assertKnownServerEvent(event: ServerEvent): void {
  switch (event.type) {
    case "turn.state":
    case "message.start":
    case "message.delta":
    case "message.end":
    case "tool.update":
    case "job.update":
    case "bot.update":
    case "bot.removed":
    case "chat.reset":
    case "silent.turn":
    case "approval.request":
    case "approval.resolved":
    case "ask.request":
    case "ask.resolved":
    case "secret.request":
    case "secret.resolved":
    case "browser.handover":
    case "browser.handover.resolved":
    case "bot.activity":
    case "subagent.activity":
    case "plan.update":
    case "context.update":
    case "message.delivery":
    case "wakeup.update":
    case "context.compacted":
    case "room.update":
    case "room.removed":
    case "room.reset":
    case "model.fallback":
    case "message.reactions":
      return;
    default:
      return assertNever(event);
  }
}

function pushPayload(
  event: ServerEvent,
  botConfig: (botId: string) => { name: string } | undefined,
  brandName: string,
): PushPayload | undefined {
  switch (event.type) {
    case "approval.request": {
      // A group's traffic is not the owner's phone: "roomId" marks what belongs to a room.
      if (event.roomId !== undefined) return undefined;
      const bot = botConfig(event.botId);
      return { title: bot?.name ?? brandName, body: `需要你确认：${event.command}`.slice(0, 120), url: `/chat/${event.botId}`, tag: `approval-${event.approvalId}` };
    }
    case "ask.request": {
      if (event.roomId !== undefined) return undefined;
      const bot = botConfig(event.botId);
      return { title: bot?.name ?? brandName, body: event.question.slice(0, 120), url: `/chat/${event.botId}`, tag: `ask-${event.askId}` };
    }
    case "browser.handover": {
      const bot = botConfig(event.botId);
      return { title: bot?.name ?? brandName, body: `需要你在浏览器里操作：${event.instruction}`.slice(0, 120), url: `/chat/${event.botId}`, tag: `handover-${event.handoverId}` };
    }
    case "message.end": {
      if (event.roomId !== undefined) return undefined;
      if (event.message.role !== "assistant") return undefined;
      // message_user is the bot telling the owner something by itself; inside a group turn its
      // bubble still belongs to the private chat, so it is pushed without an origin stamp.
      if (!isMessageUserBubbleId(event.message.id) && !isProactiveOrigin(event.message.origin)) return undefined;
      const bot = botConfig(event.botId);
      return { title: bot?.name ?? brandName, body: event.message.text.slice(0, 120), url: `/chat/${event.botId}`, tag: `bot-${event.botId}` };
    }
    case "turn.state":
    case "message.start":
    case "message.delta":
    case "tool.update":
    case "job.update":
    case "bot.update":
    case "bot.removed":
    case "chat.reset":
    case "silent.turn":
    case "approval.resolved":
    case "ask.resolved":
    case "bot.activity":
    case "subagent.activity":
    case "plan.update":
    case "context.update":
    case "message.delivery":
    case "wakeup.update":
    case "context.compacted":
    case "room.update":
    case "room.removed":
    case "room.reset":
    case "message.reactions":
    case "secret.request":
    case "secret.resolved":
    case "browser.handover.resolved":
    case "model.fallback":
      return undefined;
    default:
      return assertNever(event);
  }
}

export interface Broadcaster {
  broadcast(event: ServerEvent): void;
  broadcastError(botId: string, error: unknown): void;
}

export function createBroadcaster(deps: BroadcastDependencies): Broadcaster {
  const ownerWantsProactivePush = (): boolean => {
    const preferencesJson = deps.ownerPreferencesJson?.();
    if (preferencesJson === undefined) return true;
    try {
      const parsed: unknown = JSON.parse(preferencesJson);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return true;
      return (parsed as Record<string, unknown>)["notifyOnProactive"] !== false;
    } catch {
      return true;
    }
  };
  const broadcast = (event: ServerEvent): void => {
    assertKnownServerEvent(event);
    try {
      deps.onEvent?.(event);
    } catch (error) {
      deps.log.error({ err: String(error), event: event.type }, "onEvent hook failed");
    }
    if (event.type === "wakeup.update") deps.rememberWakeups(event.botId, event.wakeups);
    const telegram = deps.telegram();
    try {
      telegram?.handleServerEvent(event);
    } catch (error) {
      deps.log.error({ err: String(error), event: event.type }, "telegram event hook failed");
    }
    const feishu = deps.feishu();
    try {
      feishu?.handleServerEvent(event);
    } catch (error) {
      deps.log.error({ err: String(error), event: event.type }, "feishu event hook failed");
    }
    const wsTransport = deps.wsTransport();
    if (wsTransport.clientCount() === 0 && deps.pushService !== undefined) {
      const proactive = pushPayload(event, deps.botConfig, deps.brandName ?? DEFAULT_BRAND_NAME);
      if (proactive !== undefined && ownerWantsProactivePush()) {
        void deps.pushService.notifyProactive(proactive).catch((error: unknown) => {
          deps.log.warn({ err: describeError(error) }, "web push failed");
        });
      }
    }
    const frame: ServerFrame = { kind: "ev", event };
    wsTransport.broadcast(frame);
  };
  const broadcastError = (botId: string, error: unknown): void => {
    const message: ChatMessage = { id: `error-${randomUUID()}`, botId, role: "system", text: userErrorText(error), createdAt: Date.now() };
    broadcast({ type: "message.start", message });
    broadcast({ type: "message.end", botId, messageId: message.id, message });
  };
  return { broadcast, broadcastError };
}

/** The system line a failed turn leaves in the chat. */
export function userErrorText(error: unknown): string {
  return `出错了：${describeUserError(error)}`;
}

function describeUserError(error: unknown): string {
  const message = describeError(error);
  return /api[_ ]?key/i.test(message) ? "未配置模型 API 密钥，请到「设置 → 模型与密钥」填写。" : message;
}

