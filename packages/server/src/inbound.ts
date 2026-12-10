import type { BotId, ChatMessage, ServerEvent } from "@pibot/protocol";
import type { InboxRepoLike } from "./contracts.js";
import type { PendingInbound, PendingSteer } from "./chat.js";

type StampedUser = {
  inboxId?: string;
  clientId?: string;
  origin?: NonNullable<ChatMessage["origin"]>;
  fromBotId?: BotId;
};

export interface InboundTracker {
  readonly pendingInbound: Map<string, PendingInbound[]>;
  readonly pendingSteers: Map<string, PendingSteer[]>;
  readonly deliveredSteerTexts: Map<string, string[]>;
  readonly stampedUsers: Map<string, StampedUser>;
  queueOf<T>(map: Map<string, T[]>, botId: string): T[];
  takeFirst<T>(map: Map<string, T[]>, botId: string, match: (item: T) => boolean): T | undefined;
  takeEchoed<T extends { text: string; clientId?: string; inboxId?: string; messageId?: string }>(map: Map<string, T[]>, botId: string, text: string, clientIds?: readonly string[]): T[];
  stampInboundEvent(event: ServerEvent): ServerEvent;
}

export function createInboundTracker(inbox?: InboxRepoLike): InboundTracker {
  const deliveredSteerTexts = new Map<string, string[]>();
  const pendingInbound = new Map<string, PendingInbound[]>();
  const pendingSteers = new Map<string, PendingSteer[]>();
  const stampedUsers = new Map<string, StampedUser>();

  function queueOf<T>(map: Map<string, T[]>, botId: string): T[] {
    let queue = map.get(botId);
    if (queue === undefined) {
      queue = [];
      map.set(botId, queue);
    }
    return queue;
  }

  function takeFirst<T>(map: Map<string, T[]>, botId: string, match: (item: T) => boolean): T | undefined {
    const queue = map.get(botId);
    if (queue === undefined) return undefined;
    const index = queue.findIndex(match);
    if (index === -1) return undefined;
    const [item] = queue.splice(index, 1);
    if (queue.length === 0) map.delete(botId);
    return item;
  }

  function takeEchoed<T extends { text: string; clientId?: string; inboxId?: string; messageId?: string }>(map: Map<string, T[]>, botId: string, text: string, clientIds?: readonly string[]): T[] {
    if (clientIds !== undefined) {
      const queue = map.get(botId) ?? [];
      const ids = new Set(clientIds);
      const matches = (item: T): boolean => ids.has(item.clientId ?? item.inboxId ?? item.messageId ?? "");
      const echoed = queue.filter(matches);
      const remaining = queue.filter((item) => !matches(item));
      if (remaining.length === 0) map.delete(botId);
      else map.set(botId, remaining);
      return echoed;
    }
    // Legacy sessions/adapters do not supply correlation IDs.
    const single = takeFirst(map, botId, (item) => item.text === text);
    if (single !== undefined) return [single];
    const queue = map.get(botId) ?? [];
    for (let start = 0; start < queue.length; start += 1) {
      let joined: string | undefined;
      for (let end = start; end < queue.length; end += 1) {
        const item = queue[end];
        if (item === undefined) break;
        joined = joined === undefined ? item.text : `${joined}\n${item.text}`;
        if (joined === text) {
          const items = queue.splice(start, end - start + 1);
          if (queue.length === 0) map.delete(botId);
          return items;
        }
        if (!text.startsWith(`${joined}\n`)) break;
      }
    }
    return [];
  }

  function stampInboundEvent(event: ServerEvent): ServerEvent {
    if (event.type !== "message.start" && event.type !== "message.end") return event;
    const message = event.message;
    if (message.role !== "user") return event;
    let metadata = stampedUsers.get(message.id);
    if (event.type === "message.start") {
      const [pending, ...merged] = takeEchoed(pendingInbound, message.botId, message.text, message.clientIds ?? (message.clientId !== undefined ? [message.clientId] : undefined));
      for (const row of merged) {
        row.matched = true;
        if (row.inboxId !== undefined) inbox?.setStatus(row.inboxId, "running");
      }
      if (pending !== undefined) {
        pending.matched = true;
        metadata = {
          ...(pending.inboxId !== undefined ? { inboxId: pending.inboxId } : {}),
          ...(pending.clientId !== undefined ? { clientId: pending.clientId } : {}),
          ...(pending.origin !== undefined ? { origin: pending.origin } : {}),
          ...(pending.fromBotId !== undefined ? { fromBotId: pending.fromBotId } : {}),
        };
        stampedUsers.set(message.id, metadata);
      }
    }
    if (metadata === undefined) return event;
    const next = {
      ...message,
      ...(message.clientId === undefined && metadata.clientId !== undefined ? { clientId: metadata.clientId } : {}),
      ...(message.origin === undefined && metadata.origin !== undefined ? { origin: metadata.origin } : {}),
      ...(message.fromBotId === undefined && metadata.fromBotId !== undefined ? { fromBotId: metadata.fromBotId } : {}),
    };
    if (event.type === "message.end") stampedUsers.delete(message.id);
    if (event.type === "message.start") return { type: "message.start", message: next };
    return { type: "message.end", botId: event.botId, messageId: event.messageId, message: next };
  }

  return { pendingInbound, pendingSteers, deliveredSteerTexts, stampedUsers, queueOf, takeFirst, takeEchoed, stampInboundEvent };
}
