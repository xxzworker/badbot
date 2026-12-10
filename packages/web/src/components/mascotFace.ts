/**
 * Mascot faces: a small pool of eye expressions per activity, morphed with a damped spring so the
 * eyes never snap. Each eye is a closed 4-anchor path (left, top, right, bottom) in units of the
 * mascot's own rx/ry, plus roundness, fill and stroke. An oval, a > chevron and a ^ arc are all the
 * same numbers, so any face can glide into any other.
 */

export type ExpressionId = "open" | "wide" | "focused" | "sleepy" | "curious" | "confused" | "squint" | "happy";
export type FaceMood = "idle" | "thinking" | "busy" | "replying" | "waiting";

/** lx ly tx ty rx ry bx by (anchors, eye-relative units), k (roundness), fill (0..1), stroke (width). */
export type EyeShape = readonly [number, number, number, number, number, number, number, number, number, number, number];
export interface Face {
  left: EyeShape;
  right: EyeShape;
  /** Whole-pair nudge in units of rx/ry (curious glance). */
  dx: number;
  dy: number;
}

const K = 0.5523; // cubic handle for a circle
const oval = (sx = 1, sy = 1, lift = 0): EyeShape => [-sx, lift, 0, -sy + lift, sx, lift, 0, sy + lift, K, 1, 0];
const slit: EyeShape = [-1.1, 0.25, 0, -0.15, 1.1, 0.25, 0, 0.5, K, 1, 0];
// ">" for the left eye; the right eye is mirrored. The left anchor sits by the tip so the path retraces.
const chevron: EyeShape = [0.85, 0, -1, -1, 1, 0, -1, 1, 0, 0, 2.4];
// "^": the bottom anchor sits on the top one, so the outline is a single arc.
const arc: EyeShape = [-1.2, 0.4, 0, -1.1, 1.2, 0.4, 0, -1.1, K, 0, 2.4];

const pair = (left: EyeShape, right: EyeShape = left, dx = 0, dy = 0): Face => ({ left, right, dx, dy });

export const EXPRESSIONS: Record<ExpressionId, Face> = {
  open: pair(oval()),
  wide: pair(oval(1.15, 1.2)),
  focused: pair(oval(1, 0.72, 0.15)),
  sleepy: pair(slit),
  curious: pair(oval(0.95, 0.95), oval(1.12, 1.15, -0.1), 0.6, -0.35),
  confused: pair(oval(0.85, 0.85, 0.1), oval(1.05, 0.55, -0.2), -0.3, 0),
  squint: pair(chevron),
  happy: pair(arc),
};
export const EXPRESSION_IDS = Object.keys(EXPRESSIONS) as ExpressionId[];

/** Which faces each mood may wander between; the first entry is shown as soon as the mood starts. */
export function poolFor(mood: FaceMood, base: ExpressionId): ExpressionId[] {
  switch (mood) {
    case "idle":
      return [base, base, base, "curious"];
    case "thinking":
      return ["focused", "curious", "confused", base];
    case "busy":
      return ["focused", "wide", "curious", base];
    case "replying":
      return ["happy", "happy", base === "squint" ? "squint" : "wide", "happy"];
    case "waiting":
      return [base, "sleepy", base];
  }
}

/** Seconds between face changes [min, max] per mood. */
export const CADENCE: Record<FaceMood, readonly [number, number]> = {
  idle: [8, 16],
  thinking: [3.5, 7],
  busy: [3, 6],
  replying: [2.5, 5],
  waiting: [7, 14],
};

/** Pick the next face from the pool, avoiding an immediate repeat when there is a choice. */
export function pickNext(pool: readonly ExpressionId[], current: ExpressionId, rand: () => number = Math.random): ExpressionId {
  const others = pool.filter((id) => id !== current);
  const from = others.length ? others : pool;
  return from[Math.floor(rand() * from.length) % from.length]!;
}

/** Flat numeric vector of a face, for the spring: left(11) right(11) dx dy. */
export function faceVector(face: Face): number[] {
  return [...face.left, ...face.right, face.dx, face.dy];
}

export interface EyeGeometry {
  cx: number;
  cy: number;
  gap: number;
  rx: number;
  ry: number;
}

/** SVG path for one eye from its shape vector (offset `o` into the face vector). */
export function eyePath(v: readonly number[], o: number, x: number, y: number, rx: number, ry: number, mirror: boolean): string {
  const m = mirror ? -1 : 1;
  const p = (i: number) => [x + m * v[o + i]! * rx, y + v[o + i + 1]! * ry] as const;
  const L = p(0), T = p(2), R = p(4), B = p(6);
  const k = v[o + 8]!;
  const seg = (a: readonly [number, number], b: readonly [number, number], corner: readonly [number, number]) => {
    const c1 = [a[0] + k * (corner[0] - a[0]), a[1] + k * (corner[1] - a[1])];
    const c2 = [b[0] + k * (corner[0] - b[0]), b[1] + k * (corner[1] - b[1])];
    return `C ${f(c1[0]!)} ${f(c1[1]!)} ${f(c2[0]!)} ${f(c2[1]!)} ${f(b[0])} ${f(b[1])}`;
  };
  return [
    `M ${f(L[0])} ${f(L[1])}`,
    seg(L, T, [L[0], T[1]]),
    seg(T, R, [R[0], T[1]]),
    seg(R, B, [R[0], B[1]]),
    seg(B, L, [L[0], B[1]]),
    "Z",
  ].join(" ");
}
const f = (n: number) => (Math.round(n * 100) / 100).toString();

export interface EyeAttrs {
  d: string;
  fillOpacity: number;
  strokeWidth: number;
}

/** Both eyes' SVG attributes from a face vector. */
export function faceAttrs(v: readonly number[], g: EyeGeometry): [EyeAttrs, EyeAttrs] {
  const ox = v[22]! * g.rx;
  const oy = v[23]! * g.ry;
  const eye = (o: number, x: number, mirror: boolean): EyeAttrs => ({
    d: eyePath(v, o, x + ox, g.cy + oy, g.rx, g.ry, mirror),
    fillOpacity: clamp01(v[o + 9]!),
    strokeWidth: Math.max(0, v[o + 10]!),
  });
  return [eye(0, g.cx - g.gap, false), eye(11, g.cx + g.gap, true)];
}
const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/** Damped spring, semi-implicit Euler at a fixed step. */
export const SPRING = { omega: 7, zeta: 0.9, dt: 1 / 120 } as const;

export interface SpringState {
  x: number[];
  v: number[];
}

/** One fixed step toward `target`; returns true once everything has settled. */
export function springStep(s: SpringState, target: readonly number[], omega = SPRING.omega, zeta = SPRING.zeta, dt = SPRING.dt): boolean {
  let settled = true;
  for (let i = 0; i < s.x.length; i++) {
    const a = omega * omega * (target[i]! - s.x[i]!) - 2 * zeta * omega * s.v[i]!;
    s.v[i] = s.v[i]! + a * dt;
    s.x[i] = s.x[i]! + s.v[i]! * dt;
    if (Math.abs(target[i]! - s.x[i]!) > 1e-3 || Math.abs(s.v[i]!) > 1e-3) settled = false;
  }
  if (settled) for (let i = 0; i < s.x.length; i++) { s.x[i] = target[i]!; s.v[i] = 0; }
  return settled;
}
