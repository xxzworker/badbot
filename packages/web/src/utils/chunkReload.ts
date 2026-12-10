/**
 * A deploy replaces the whole dist directory, so the hashed chunk an already-open page asks for
 * disappears: the import 404s, React gets a rejected promise and renders the error screen, and
 * the owner has to reload by hand. The messages below are what Vite/Chrome/Safari/Firefox say
 * for exactly that.
 */
const CHUNK_FAILURE =
  /failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module|chunkloaderror/i;

const RELOAD_GUARD_KEY = "pibot.chunkReloadAt";

/** A second failure this soon means the reload did not help: show the error instead of looping. */
const RELOAD_GUARD_MS = 10_000;

export function isChunkLoadFailure(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return CHUNK_FAILURE.test(message);
}

/** A reload is only worth it when the last one was not moments ago. */
export function shouldReloadForMissingChunk(now: number, lastReloadAt: number | null): boolean {
  return lastReloadAt === null || now - lastReloadAt > RELOAD_GUARD_MS;
}

function lastReloadAt(): number | null {
  try {
    const raw = sessionStorage.getItem(RELOAD_GUARD_KEY);
    if (raw === null) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/** Reloads into the build the server actually has. Returns whether it reloaded. */
export function reloadOnceForMissingChunk(now: number = Date.now()): boolean {
  if (!shouldReloadForMissingChunk(now, lastReloadAt())) return false;
  try {
    sessionStorage.setItem(RELOAD_GUARD_KEY, String(now));
  } catch {
    // Private mode: without a note the guard cannot count, one reload is still right.
  }
  window.location.reload();
  return true;
}

/**
 * Wraps a `() => import(...)` factory for a lazy route: a chunk that is gone after a deploy
 * reloads once instead of ending on the error screen.
 */
export function retryAfterDeploy<T>(load: () => Promise<{ default: T }>): () => Promise<{ default: T }> {
  return () =>
    load().catch((error: unknown) => {
      if (isChunkLoadFailure(error)) reloadOnceForMissingChunk();
      throw error;
    });
}
