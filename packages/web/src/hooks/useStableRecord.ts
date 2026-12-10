import { useRef } from "react";

/** The previous record when `next` has the same keys and equal values, else `next`. */
export function keepStableRecord<T>(
  previous: Readonly<Record<string, T>>,
  next: Record<string, T>,
  same: (a: T, b: T) => boolean = Object.is,
): Record<string, T> {
  const keys = Object.keys(next);
  if (keys.length !== Object.keys(previous).length) return next;
  for (const key of keys) {
    if (!(key in previous) || !same(previous[key] as T, next[key] as T)) return next;
  }
  return previous as Record<string, T>;
}

/**
 * Keeps a derived per-chat record's identity while its contents stay the same, so a memoized
 * consumer (the chat list) skips the render a streamed token would otherwise cause.
 */
export function useStableRecord<T>(next: Record<string, T>, same: (a: T, b: T) => boolean = Object.is): Record<string, T> {
  const ref = useRef(next);
  ref.current = keepStableRecord(ref.current, next, same);
  return ref.current;
}
