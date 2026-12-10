import { useLayoutEffect, useRef } from "react";

/** Longer than the entrance animation (320ms), so a row keeps its class until the animation ends. */
const ENTRANCE_MS = 380;

/**
 * Tells which messages arrived since this conversation last rendered, so only new messages
 * animate in. The first render of a conversation starts none: history loads, and rows that
 * virtualization mounts again while scrolling, must not replay the entrance. Older history
 * prepended above the first message is not new either. An entrance lasts ENTRANCE_MS, so later
 * renders of the same row do not cut it short.
 */
export function useNewMessageIds(conversationKey: string, ids: readonly string[]): (id: string) => boolean {
  const seen = useRef<{ key: string; first: string | undefined; ids: ReadonlySet<string> } | null>(null);
  const started = useRef(new Map<string, number>());
  const prev = seen.current;
  const now = Date.now();
  const first = ids[0];

  if (!prev || prev.key !== conversationKey) {
    started.current.clear();
  } else if (prev.ids.size === 0) {
    // When previous was empty, any newly appended message animates in
    for (const id of ids) {
      started.current.set(id, now);
    }
  } else if (first === prev.first || prev.ids.has(first ?? "")) {
    for (const id of ids) {
      if (!prev.ids.has(id)) started.current.set(id, now);
    }
  }
  for (const [id, at] of started.current) {
    if (now - at >= ENTRANCE_MS) started.current.delete(id);
  }

  useLayoutEffect(() => {
    seen.current = { key: conversationKey, first: ids[0], ids: new Set(ids) };
  });

  return (id) => started.current.has(id);
}
