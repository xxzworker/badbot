import type { PendingJobBatch } from "@pibot/core";
import type { ServerEvent } from "@pibot/protocol";
import type { ChatHandlers, PendingInbound } from "./chat.js";
import type { InboundTracker } from "./inbound.js";
import type { BotRuntimeLike, InboxRepoLike, SessionPoolLike } from "./contracts.js";

/**
 * Dispose and recreate a bot's session while handing off any pending job results to the
 * replacement session instead of failing them with "会话已关闭".
 */
export async function rebuildBotSession(
  pool: SessionPoolLike,
  botId: string,
  transferred?: PendingJobBatch,
): Promise<BotRuntimeLike> {
  const pending = transferred ?? pool.get(botId)?.session.takePendingJobBatch?.();
  await pool.dispose(botId);
  let fresh: BotRuntimeLike;
  try {
    fresh = await pool.getOrCreate(botId);
  } catch (error) {
    pending?.reject(error);
    throw error;
  }
  if (pending !== undefined) {
    if (fresh.session.deliverJobBatch !== undefined) {
      void fresh.session.deliverJobBatch(pending).catch(() => undefined);
    } else {
      pending.reject(new Error("会话已关闭，结果下次启动时再送。"));
    }
  }
  return fresh;
}

export interface EventSubscriptionDependencies {
  pool: SessionPoolLike;
  inbound: InboundTracker;
  chatHandlers: ChatHandlers;
  inbox?: InboxRepoLike;
  pendingInbound: Map<string, PendingInbound[]>;
  pendingRestart: Set<string>;
  broadcast: (event: ServerEvent) => void;
}

export function subscribeSessionEvents(deps: EventSubscriptionDependencies): () => void {
  const { pool, inbound, chatHandlers, inbox, pendingInbound, pendingRestart, broadcast } = deps;
  const { pendingSteers, deliveredSteerTexts, stampedUsers } = inbound;
  return pool.subscribe((botId, event) => {
    const stampedEvent = inbound.stampInboundEvent(event);
    if (stampedEvent.type === "message.start" && stampedEvent.message.role === "user") {
      const metadata = stampedUsers.get(stampedEvent.message.id);
      if (process.env["PIBOT_CHAOS_CRASH_AFTER_TRANSCRIPT_WRITE"] === "1") process.kill(process.pid, "SIGKILL");
      if (metadata?.inboxId !== undefined) inbox?.setStatus(metadata.inboxId, "running");
    }
    if (stampedEvent.type === "message.start" && stampedEvent.message.role === "user") {
      const text = stampedEvent.message.text;
      const delivered = inbound.takeEchoed(pendingSteers, botId, text, stampedEvent.message.clientIds ?? (stampedEvent.message.clientId !== undefined ? [stampedEvent.message.clientId] : undefined));
      if (delivered.length > 0) {
        inbound.queueOf(deliveredSteerTexts, botId).push(text);
        for (const pending of delivered) {
          broadcast({ type: "message.delivery", botId, messageId: pending.messageId, ...(pending.clientId !== undefined ? { clientId: pending.clientId } : {}), state: "delivered" });
        }
        return;
      }
    }
    if (stampedEvent.type === "message.end" && stampedEvent.message.role === "user") {
      if (inbound.takeFirst(deliveredSteerTexts, botId, (item) => item === stampedEvent.message.text) !== undefined) return;
    }
    broadcast(stampedEvent);
    if (stampedEvent.type === "turn.state" && stampedEvent.state === "idle") {
      inbox?.settleRunning(botId, "done");
      const stillQueued = inbox === undefined ? undefined : new Set(inbox.listQueued(botId).map((row) => row.id));
      for (const pending of [...(pendingInbound.get(botId) ?? [])]) {
        if (pending.matched === true || pending.retain === true) continue;
        if (pending.inboxId !== undefined && stillQueued?.has(pending.inboxId) === true) continue;
        chatHandlers.removePendingInbound(botId, pending);
      }
      if (pendingRestart.has(botId)) {
        pendingRestart.delete(botId);
        void rebuildBotSession(pool, botId).catch((error: unknown) => {
          console.error("session restart failed", botId, error);
        });
      }
    }
  });
}

