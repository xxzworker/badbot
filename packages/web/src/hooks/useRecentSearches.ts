import { useCallback, useEffect, useState } from "react";

/** A conversation the user opened from search, or was in when search opened. */
export interface RecentSearchTarget {
  kind: "bot" | "room";
  id: string;
}

const STORAGE_KEY = "pibot.search.recent";
/** Eight is what fits one screen of the search panel without turning it into a history browser. */
const MAX_TARGETS = 8;

function isTarget(value: unknown): value is RecentSearchTarget {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { kind?: unknown; id?: unknown };
  return (
    (candidate.kind === "bot" || candidate.kind === "room") &&
    typeof candidate.id === "string" &&
    candidate.id !== ""
  );
}

/** The stored list, in most-recent-first order; anything malformed is dropped instead of thrown. */
export function readRecentSearchTargets(): RecentSearchTarget[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isTarget).slice(0, MAX_TARGETS);
  } catch {
    return [];
  }
}

function writeRecentSearchTargets(targets: readonly RecentSearchTarget[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(targets));
  } catch {
    // Private mode / storage full: the list simply does not survive the session.
  }
}

/**
 * The "最近" row above the phone's search results. It only stores ids: the panel resolves them
 * against the bots and rooms it was given, so a conversation that was deleted just drops out.
 */
export function useRecentSearchTargets(): {
  recent: RecentSearchTarget[];
  remember: (target: RecentSearchTarget) => void;
  clear: () => void;
} {
  const [recent, setRecent] = useState<RecentSearchTarget[]>(readRecentSearchTargets);

  const remember = useCallback((target: RecentSearchTarget) => {
    setRecent((current) => {
      const next = [
        target,
        ...current.filter((item) => item.kind !== target.kind || item.id !== target.id),
      ].slice(0, MAX_TARGETS);
      writeRecentSearchTargets(next);
      return next;
    });
  }, []);

  const clear = useCallback(() => {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {}
    setRecent([]);
  }, []);

  // Another tab may have cleared the list; keep this one in step.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEY) return;
      setRecent(readRecentSearchTargets());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  return { recent, remember, clear };
}
