/*
 * What moves in the chat moves one way: across fast and up slower, both in 300ms. The curves are
 * iOS's, as tweb takes them for its sent messages and its list (src/components/chat/bubbleShape.ts in
 * tweb, re-implemented here from the idea); a way that goes both across and up bends, and the list
 * making room goes up on the same curve as a message landing in it, so the two arrive together.
 *
 * Movement is handed to the compositor (transform and opacity through the Web Animations API) and
 * only plays when the reader has not asked for reduced motion and the page is in sight. With reduced
 * motion, things that travel just stand where they end (styles/base.css shortens what CSS plays).
 * The same values exist for CSS as --move-ms, --curve-x and --curve-y (styles/tokens.css).
 */

export const MOVE_MS = 300;

export type Curve = readonly [number, number, number, number];

export const CURVE_X: Curve = [0.23, 1, 0.32, 1];
export const CURVE_Y: Curve = [0.1992, 0.0106, 0.2792, 0.9103];

const easing = (curve: Curve): string => `cubic-bezier(${curve.join(", ")})`;
export const EASING_X = easing(CURVE_X);
export const EASING_Y = easing(CURVE_Y);

/** Whether movement plays now: full motion, a visible page and a browser that animates elements. */
export function canMove(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  if (typeof Element.prototype.animate !== "function") return false;
  if (document.visibilityState === "hidden") return false;
  return window.matchMedia("(prefers-reduced-motion: no-preference)").matches;
}

/** The progress a CSS cubic-bezier gives at time `t` (0..1), for motion driven frame by frame (scrolling). */
export function bezierAt(curve: Curve, t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const [x1, y1, x2, y2] = curve;
  const at = (a: number, b: number, s: number): number => 3 * a * s * (1 - s) ** 2 + 3 * b * s * s * (1 - s) + s ** 3;
  // x(s) only grows on 0..1, so halving the interval finds the s whose x is t.
  let low = 0;
  let high = 1;
  let s = t;
  for (let i = 0; i < 24; i++) {
    s = (low + high) / 2;
    if (at(x1, x2, s) < t) low = s;
    else high = s;
  }
  return at(y1, y2, s);
}

/** How far an element is moved up or down right now by the transforms playing on it. */
export function currentShiftY(el: Element): number {
  const transform = getComputedStyle(el).transform;
  if (transform === "" || transform === "none" || typeof DOMMatrixReadOnly === "undefined") return 0;
  return new DOMMatrixReadOnly(transform).m42;
}
