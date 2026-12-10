/**
 * Height of the visible app chrome, for `--app-height`.
 *
 * iOS Safari's visualViewport is 0 (or a few pixels) on some resume / rotate / first-layout
 * frames. Writing that into `html, body { height: var(--app-height) }` collapses the whole
 * tree — the chat column is in flow, so the message list paints as a blank page. Ignore those
 * frames and keep the last real height (or fall back to innerHeight).
 */
const MIN_APP_HEIGHT_PX = 80;

export function readAppHeightPx(visualHeight: number | undefined, innerHeight: number): number | null {
  const raw = visualHeight !== undefined && visualHeight > 0 ? visualHeight : innerHeight;
  const height = Math.round(raw);
  if (!Number.isFinite(height) || height < MIN_APP_HEIGHT_PX) return null;
  return height;
}
