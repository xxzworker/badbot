import { useEffect, useMemo, useRef, useState } from "react";
import type { BotView, RoomView, SearchHit, SearchResult } from "@pibot/protocol";
import { api } from "../api/index.js";
import type { ConversationKey } from "../types.js";

/** Hits that belong to one conversation, as the search panel groups them. */
export interface SearchHitGroup {
  key: string;
  name: string;
  avatar: string;
  isRoom: boolean;
  hits: SearchHit[];
}

export interface SearchHitsState {
  loading: boolean;
  failed: boolean;
  result: SearchResult | null;
  groups: SearchHitGroup[];
  /** The same hits as `groups`, flattened in the order they are drawn (for arrow keys / Enter). */
  allHits: SearchHit[];
}

const EMPTY: SearchHitsState = { loading: false, failed: false, result: null, groups: [], allHits: [] };

/**
 * The message index behind every search shell: a debounce, a stale-response guard, and the
 * per-conversation grouping. `enabled` is false while the shell is closed, so a closed panel does
 * not fire a request.
 */
export function useSearchHits(
  query: string,
  enabled: boolean,
  bots: readonly BotView[],
  rooms: readonly RoomView[],
  chat?: ConversationKey,
): SearchHitsState {
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [result, setResult] = useState<SearchResult | null>(null);
  const searchSeq = useRef(0);

  useEffect(() => {
    const seq = ++searchSeq.current;
    if (!enabled || !query.trim()) {
      setResult(null);
      setFailed(false);
      setLoading(false);
      return;
    }

    const timer = setTimeout(() => {
      // a slower, older response must not overwrite a newer query's results
      setLoading(true);
      setFailed(false);
      api
        .search(query.trim(), chat)
        .then((res) => {
          if (seq !== searchSeq.current) return;
          setResult(res);
        })
        .catch((err: unknown) => {
          if (seq !== searchSeq.current) return;
          console.error("Search failed:", err);
          setResult(null);
          setFailed(true);
        })
        .finally(() => {
          if (seq === searchSeq.current) setLoading(false);
        });
    }, 200);

    return () => {
      clearTimeout(timer);
      searchSeq.current += 1;
    };
  }, [query, enabled, chat]);

  // Group by chat: a group chat is keyed by its room (its hits have no single bot), a DM by its bot.
  // The flat list follows the grouped order so the arrow keys, Enter and the highlighted row agree.
  return useMemo(() => {
    if (result === null) return { ...EMPTY, loading, failed };
    const map = new Map<string, SearchHitGroup>();
    for (const hit of result.hits) {
      const key = hit.roomId ? `room:${hit.roomId}` : `bot:${hit.botId}`;
      let group = map.get(key);
      if (!group) {
        const room = hit.roomId ? rooms.find((r) => r.id === hit.roomId) : undefined;
        const bot = bots.find((b) => b.id === hit.botId);
        group = {
          key,
          name: hit.roomId ? (room?.name ?? "群聊") : (bot?.name || hit.botId),
          avatar: hit.roomId ? (room?.avatar ?? "👥") : (bot?.avatar || "🤖"),
          isRoom: Boolean(hit.roomId),
          hits: [],
        };
        map.set(key, group);
      }
      group.hits.push(hit);
    }
    const groups = [...map.values()];
    return { loading, failed, result, groups, allHits: groups.flatMap((g) => g.hits) };
  }, [bots, failed, loading, result, rooms]);
}
