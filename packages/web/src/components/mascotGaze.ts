/**
 * Hover-only "look at the pointer" for the mascots, plus the one-shot backflip.
 *
 * Each mascot listens on its own element (or the row it sits in): only while the pointer is over it does it
 * look (eye group slides toward the pointer, body leans the same way, like a jelly twisting to
 * look). Every other mascot stays centred. Leaving glides eyes and body back to rest more slowly once `.is-gazing` is cleared
 * (see `.mascot-gaze` / `.mascot-lean` transitions in chat.css).
 */

export interface GazeLimits {
  /** Furthest the eye group may travel, in SVG units (viewBox 0 0 64 64), on each axis. */
  maxX: number;
  maxY: number;
}

export interface GazeOffset {
  x: number;
  y: number;
  /** Horizontal look, -1..1 (left..right). */
  turn: number;
  /** Vertical look, -1..1 (up..down). */
  lift: number;
}

export const GAZE_REST: GazeOffset = { x: 0, y: 0, turn: 0, lift: 0 };

/** How much the eye group narrows at a full sideways look (2.5D head turn). */
const TURN_SQUEEZE = 0.1;
/** Body lean at a full sideways look: degrees of tilt and SVG units of sway. */
const LEAN_DEG = 5;
const LEAN_SHIFT = 1.4;
const LEAN_LIFT = 0.8;

type Rect = { left: number; top: number; width: number; height: number };

/**
 * Where a mascot occupying `rect` should look for a pointer at (px, py) over it.
 * Measured against the avatar's own half-size, so the pointer at the avatar's edge pins the eyes
 * to their limit and the centre looks straight ahead, at any avatar size.
 */
export function gazeOffset(rect: Rect, px: number, py: number, limits: GazeLimits): GazeOffset {
  const half = Math.max(rect.width, rect.height) / 2;
  if (half <= 0) return GAZE_REST;
  let nx = (px - (rect.left + rect.width / 2)) / half;
  let ny = (py - (rect.top + rect.height / 2)) / half;
  const len = Math.hypot(nx, ny);
  if (len < 0.02) return GAZE_REST;
  // Clamp to the unit circle, then ease out so small moves near the centre still read.
  const t = Math.min(1, len);
  const reach = 1 - (1 - t) * (1 - t);
  nx = (nx / len) * reach;
  ny = (ny / len) * reach;
  return { x: nx * limits.maxX, y: ny * limits.maxY, turn: nx, lift: ny };
}

export function gazeTransform({ x, y, turn }: GazeOffset): string {
  if (x === 0 && y === 0) return "";
  const squeeze = 1 - TURN_SQUEEZE * Math.abs(turn);
  return `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px) scaleX(${squeeze.toFixed(3)})`;
}

/** The body leans and sways toward where the eyes look; a little lighter than the eyes. */
export function leanTransform({ turn, lift }: GazeOffset): string {
  if (turn === 0 && lift === 0) return "";
  return `translate(${(turn * LEAN_SHIFT).toFixed(2)}px, ${(lift * LEAN_LIFT).toFixed(2)}px) rotate(${(turn * LEAN_DEG).toFixed(2)}deg)`;
}

/** What followPointer needs from the DOM; kept minimal so it can be exercised without a browser. */
export interface GazeHost {
  getBoundingClientRect(): Rect;
  classList: { add(token: string): void; remove(token: string): void };
  addEventListener(type: string, fn: (e: Event) => void, opts?: AddEventListenerOptions): void;
  removeEventListener(type: string, fn: (e: Event) => void): void;
}
export interface Styled {
  style: { transform: string };
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

const raf: (cb: () => void) => number =
  typeof requestAnimationFrame === "function" ? requestAnimationFrame : (cb) => (cb(), 0);
const caf: (id: number) => void =
  typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : () => {};

/**
 * While the pointer is over `area` (the avatar itself by default, or e.g. the whole chat row it
 * sits in), slide `gaze` (eye group) toward it and lean `lean` (body wrapper) the same way; on
 * leave, return both to rest (CSS uses a slower ease when `.is-gazing` is removed from `host`).
 * One rAF write per frame per hovered avatar; avatars that are not hovered never do any work.
 * Returns an unsubscribe.
 */
export function followPointer(
  host: GazeHost,
  gaze: Styled,
  lean: Styled | null,
  limits: GazeLimits,
  area: GazeHost = host
): () => void {
  if (prefersReducedMotion()) return () => {};
  let pointer: { x: number; y: number } | null = null;
  let frame = 0;
  let lastGaze = "";
  let lastLean = "";

  const write = () => {
    frame = 0;
    const offset = pointer
      ? gazeOffset(host.getBoundingClientRect(), pointer.x, pointer.y, limits)
      : GAZE_REST;
    const g = gazeTransform(offset);
    const l = leanTransform(offset);
    if (g !== lastGaze) gaze.style.transform = lastGaze = g;
    if (lean && l !== lastLean) lean.style.transform = lastLean = l;
  };
  const schedule = () => {
    if (!frame) frame = raf(write) || 0;
  };
  const onEnter = (e: Event) => {
    host.classList.add("is-gazing");
    const { clientX, clientY } = e as PointerEvent;
    pointer = { x: clientX, y: clientY };
    schedule();
  };
  const onMove = (e: Event) => {
    const { clientX, clientY } = e as PointerEvent;
    pointer = { x: clientX, y: clientY };
    schedule();
  };
  const onLeave = () => {
    // Drop .is-gazing first so the slower "return" transition is already active when we clear transform.
    host.classList.remove("is-gazing");
    pointer = null;
    schedule();
  };

  area.addEventListener("pointerenter", onEnter, { passive: true });
  area.addEventListener("pointermove", onMove, { passive: true });
  area.addEventListener("pointerleave", onLeave, { passive: true });
  area.addEventListener("pointercancel", onLeave, { passive: true });
  return () => {
    area.removeEventListener("pointerenter", onEnter);
    area.removeEventListener("pointermove", onMove);
    area.removeEventListener("pointerleave", onLeave);
    area.removeEventListener("pointercancel", onLeave);
    if (frame) caf(frame);
    frame = 0;
    host.classList.remove("is-gazing");
    gaze.style.transform = "";
    if (lean) lean.style.transform = "";
  };
}

/**
 * Play the one-shot backflip on a mascot's `.mascot-flip` group (or the mascot svg itself).
 * Restarts cleanly if called mid-flip; the class is removed when the animation ends.
 */
export function playMascotFlip(target: Element | null | undefined): void {
  if (!target || prefersReducedMotion()) return;
  const el = target.classList.contains("mascot-flip")
    ? target
    : target.querySelector(".mascot-flip");
  if (!el) return;
  el.classList.remove("is-flipping");
  void (el as HTMLElement | SVGElement).getBoundingClientRect(); // restart the animation
  el.classList.add("is-flipping");
  const done = (e: Event) => {
    if (e.target !== el) return; // breathe/blink animations below bubble up too
    el.classList.remove("is-flipping");
    el.removeEventListener("animationend", done);
  };
  el.addEventListener("animationend", done);
}
