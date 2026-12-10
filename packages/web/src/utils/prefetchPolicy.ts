import type { BotView, RoomView } from "@pibot/protocol";
import type { ConversationKey, SidebarPreview } from "../types.js";

export interface NetworkHints {
  saveData?: boolean | undefined;
  effectiveType?: string | undefined;
}

interface NavigatorWithConnection {
  connection?: {
    saveData?: boolean;
    effectiveType?: string;
  };
}

export function readNetworkHints(): NetworkHints {
  if (typeof navigator === "undefined") return {};
  const conn = (navigator as NavigatorWithConnection).connection;
  if (!conn) return {};
  return {
    saveData: conn.saveData === true,
    effectiveType: typeof conn.effectiveType === "string" ? conn.effectiveType : undefined,
  };
}

export function prefetchLimit(pageLayout: boolean, network: NetworkHints = readNetworkHints()): number {
  if (network.saveData) return 0;
  if (network.effectiveType === "slow-2g" || network.effectiveType === "2g") return 2;
  return pageLayout ? 5 : 12;
}

export function selectPrefetchKeys(params: {
  bots: readonly BotView[];
  rooms: readonly RoomView[];
  previews: Readonly<Record<string, SidebarPreview>>;
  loadedKeys?: Readonly<Record<string, boolean>> | undefined;
  pageLayout: boolean;
  network?: NetworkHints | undefined;
}): ConversationKey[] {
  const limit = prefetchLimit(params.pageLayout, params.network);
  if (limit <= 0) return [];

  const candidates: Array<{ key: ConversationKey; time: number }> = [];
  for (const bot of params.bots) {
    const key: ConversationKey = `bot:${bot.id}`;
    if (params.loadedKeys?.[key]) continue;
    const time = Math.max(params.previews[key]?.time ?? 0, bot.lastMessageAt ?? 0);
    candidates.push({ key, time });
  }
  for (const room of params.rooms) {
    const key: ConversationKey = `room:${room.id}`;
    if (params.loadedKeys?.[key]) continue;
    const time = params.previews[key]?.time ?? 0;
    candidates.push({ key, time });
  }

  candidates.sort((a, b) => b.time - a.time);
  return candidates.slice(0, limit).map((item) => item.key);
}

/** Runs conversation prefetches in small staggered batches so mobile radios and React state stay responsive. */
export function schedulePrefetchBatch(
  keys: readonly ConversationKey[],
  loadOne: (key: ConversationKey) => void,
  batchSize = 2,
  gapMs = 120,
): () => void {
  if (keys.length === 0) return () => undefined;
  let index = 0;
  let timer: number | undefined;
  let cancelled = false;

  const pump = (): void => {
    if (cancelled) return;
    const end = Math.min(index + batchSize, keys.length);
    for (; index < end; index++) {
      loadOne(keys[index]!);
    }
    if (index < keys.length) {
      timer = window.setTimeout(pump, gapMs);
    }
  };

  pump();
  return () => {
    cancelled = true;
    if (timer !== undefined) window.clearTimeout(timer);
  };
}
