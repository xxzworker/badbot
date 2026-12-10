import React, { useEffect, useRef } from "react";
import type { BotActivity, TurnState } from "@pibot/protocol";
import { followPointer, playMascotFlip, type GazeLimits } from "./mascotGaze.js";
import {
  CADENCE,
  EXPRESSIONS,
  SPRING,
  faceAttrs,
  faceVector,
  pickNext,
  poolFor,
  springStep,
  type ExpressionId,
  type FaceMood,
  type SpringState,
} from "./mascotFace.js";

/** Emoji the app has always stored for "no custom avatar"; it now means the default mascot. */
export const DEFAULT_BOT_AVATAR = "🤖";

interface EyeSpec {
  /** Centre of the eye pair, SVG units. */
  cx: number;
  cy: number;
  /** Half the distance between the two eyes. */
  gap: number;
  rx: number;
  ry: number;
  /** Thin round glasses that travel with the eyes (nerd). */
  glasses?: boolean;
  /** Squeezed > < chevron eyes instead of ovals. */
  squint?: boolean;
}

interface MascotSpec {
  color: string;
  /** Clean, rounded body outline in a 64x64 box. */
  path: string;
  eyes: EyeSpec;
  /** How far the eye group may slide toward the pointer before it would leave the body. */
  gaze: GazeLimits;
}

/**
 * Flat jelly mascots: a clean rounded body with two small solid white eyes, chibi-style (small,
 * close together, a touch above centre). Hovering an avatar makes it look at the pointer: the eye
 * group slides that way and the body leans after it (mascotGaze.ts); off hover it rests centred.
 * The body breathes gently while idle and trembles lightly while busy (.mascot-body in chat.css);
 * double-click (or the `flip` prop) plays a one-shot backflip. Stored in BotConfig.avatar as "mascot:<id>".
 */
const MASCOTS = {
  // rounded hexagon
  hex: {
    color: "#ee7a32",
    path: "M55.25 26.5C57.5 30.4 57.5 35.6 55.25 39.5L49.25 49.89C47 53.78 42.5 56.38 38 56.38L26 56.38C21.5 56.38 17 53.78 14.75 49.89L8.75 39.5C6.5 35.6 6.5 30.4 8.75 26.5L14.75 16.11C17 12.22 21.5 9.62 26 9.62L38 9.62C42.5 9.62 47 12.22 49.25 16.11Z",
    eyes: { cx: 32, cy: 31, gap: 6.5, rx: 3, ry: 4.2 },
    gaze: { maxX: 6.5, maxY: 5 },
  },
  // soft square
  boost: {
    color: "#f59e0b",
    path: "M24 9H40A16 16 0 0 1 56 25V39A16 16 0 0 1 40 55H24A16 16 0 0 1 8 39V25A16 16 0 0 1 24 9Z",
    eyes: { cx: 32, cy: 30, gap: 6.5, rx: 3, ry: 4.2 },
    gaze: { maxX: 7.5, maxY: 6 },
  },
  // circle
  turbo: {
    color: "#1680f3",
    path: "M6.5 33A25.5 25.5 0 1 1 57.5 33A25.5 25.5 0 1 1 6.5 33Z",
    eyes: { cx: 32, cy: 31, gap: 6.5, rx: 3, ry: 4.2 },
    gaze: { maxX: 7, maxY: 6 },
  },
  // rounded screen with thin round glasses
  nerd: {
    color: "#18181c",
    path: "M20.5 11H43.5A14 14 0 0 1 57.5 25V41A14 14 0 0 1 43.5 55H20.5A14 14 0 0 1 6.5 41V25A14 14 0 0 1 20.5 11Z",
    eyes: { cx: 32, cy: 31, gap: 7.5, rx: 2.4, ry: 3.3, glasses: true },
    gaze: { maxX: 7, maxY: 5.5 },
  },
  // ink drop
  ink: {
    color: "#16161a",
    path: "M29.4 9.6C30.6 7.6 33.4 7.6 34.6 9.6C39.6 17.5 52.5 26.5 52.5 38.5A20.5 20.5 0 0 1 11.5 38.5C11.5 26.5 24.4 17.5 29.4 9.6Z",
    eyes: { cx: 32, cy: 37, gap: 5.5, rx: 2.8, ry: 3.9 },
    gaze: { maxX: 5.5, maxY: 5 },
  },
  // pill
  mint: {
    color: "#22c55e",
    path: "M21.5 16H42.5A17 17 0 0 1 59.5 33V33A17 17 0 0 1 42.5 50H21.5A17 17 0 0 1 4.5 33V33A17 17 0 0 1 21.5 16Z",
    eyes: { cx: 32, cy: 32, gap: 7, rx: 3, ry: 3.9 },
    gaze: { maxX: 9, maxY: 4 },
  },
  // rounded star
  star: {
    color: "#3e7bf2",
    path: "M27.27 13.89C30.11 9.46 33.89 9.46 36.73 13.89L38.46 16.6C40.4 19.63 44.02 22.26 47.5 23.17L50.61 23.98C55.71 25.31 56.88 28.91 53.54 32.98L51.5 35.46C49.22 38.24 47.83 42.49 48.05 46.09L48.24 49.3C48.55 54.55 45.48 56.78 40.58 54.86L37.59 53.69C34.23 52.37 29.77 52.37 26.41 53.69L23.42 54.86C18.52 56.78 15.45 54.55 15.76 49.3L15.95 46.09C16.17 42.49 14.78 38.24 12.5 35.46L10.46 32.98C7.12 28.91 8.29 25.31 13.39 23.98L16.5 23.17C19.98 22.26 23.6 19.63 25.54 16.6Z",
    eyes: { cx: 32, cy: 33, gap: 5.5, rx: 2.8, ry: 3.9 },
    gaze: { maxX: 4, maxY: 3 },
  },
  // wide bean
  grape: {
    color: "#8a63e8",
    path: "M5 34A27 21 0 1 1 59 34A27 21 0 1 1 5 34Z",
    eyes: { cx: 32, cy: 33, gap: 7, rx: 3, ry: 4.1 },
    gaze: { maxX: 9, maxY: 5 },
  },
  // heart
  peach: {
    color: "#f43f5e",
    path: "M32 55.2C30.9 55.2 29.6 54.5 28.3 53.6C19.4 47.3 6.5 38.2 6.5 24.6C6.5 15.8 13 9.5 20.8 9.5C25.6 9.5 29.6 12 32 15.9C34.4 12 38.4 9.5 43.2 9.5C51 9.5 57.5 15.8 57.5 24.6C57.5 38.2 44.6 47.3 35.7 53.6C34.4 54.5 33.1 55.2 32 55.2Z",
    eyes: { cx: 32, cy: 27, gap: 6, rx: 3, ry: 4.1 },
    gaze: { maxX: 6, maxY: 4.5 },
  },
  // > < squint, round blob
  giggle: {
    color: "#d946ef",
    path: "M32 8C47 8 57 18 57 33C57 47 46 56 32 56C18 56 7 47 7 33C7 18 17 8 32 8Z",
    eyes: { cx: 32, cy: 31, gap: 7, rx: 2.6, ry: 3.2, squint: true },
    gaze: { maxX: 8, maxY: 6 },
  },
  // > < squint, rounded square
  mochi: {
    color: "#ec4899",
    path: "M18 10H46A10 10 0 0 1 56 20V44A12 12 0 0 1 44 56H20A12 12 0 0 1 8 44V20A10 10 0 0 1 18 10Z",
    eyes: { cx: 32, cy: 32, gap: 7.5, rx: 2.6, ry: 3.2, squint: true },
    gaze: { maxX: 8, maxY: 6 },
  },
  // > < squint, wide bean
  dizzy: {
    color: "#06b6d4",
    path: "M5 35A27 20 0 1 1 59 35A27 20 0 1 1 5 35Z",
    eyes: { cx: 32, cy: 34, gap: 7, rx: 2.4, ry: 3, squint: true },
    gaze: { maxX: 9, maxY: 4.5 },
  },
  // > < squint, droplet
  pout: {
    color: "#84cc16",
    path: "M32 6C40 18 54 28 54 40A22 18 0 0 1 10 40C10 28 24 18 32 6Z",
    eyes: { cx: 32, cy: 39, gap: 6.5, rx: 2.4, ry: 3, squint: true },
    gaze: { maxX: 7, maxY: 4 },
  },
  triangle: { color: "#da9832", path: "M 32 9.5 C 35.5 9.5 38 12.8 49 33 C 56.5 46.5 53 54.5 41 54.5 L 23 54.5 C 11 54.5 7.5 46.5 15 33 C 26 12.8 28.5 9.5 32 9.5 Z", eyes: { cx: 32, cy: 36.5, gap: 6.5, rx: 2.8, ry: 4 }, gaze: { maxX: 6, maxY: 4.5 } },
  cloud: { color: "#da9832", path: "M 15 50.5 C 8.5 50.5 6.5 43.8 8.5 38 C 9.5 32 15 28 20 28 C 22 18.5 29 13.5 38 13.5 C 47 13.5 52 19.5 53 27 C 58 28 62 33 61 39.5 C 60 47.5 55 50.5 47 50.5 Z", eyes: { cx: 32, cy: 33.5, gap: 6.5, rx: 2.8, ry: 4.1 }, gaze: { maxX: 7, maxY: 5 } },
  clover: { color: "#da9832", path: "M 32 18 C 36 10 44 10 48 16 C 52 22 50 30 42 32 C 50 34 52 42 48 48 C 44 54 36 54 32 46 C 28 54 20 54 16 48 C 12 42 14 34 22 32 C 14 30 12 22 16 16 C 20 10 28 10 32 18 Z", eyes: { cx: 32, cy: 32, gap: 6, rx: 2.6, ry: 3.8 }, gaze: { maxX: 5.5, maxY: 4.5 } },
  prism: { color: "#da9832", path: "M 26 9.5 L 45 14.5 C 51.5 16.5 55.5 22.5 53.5 29.5 L 48.5 47.5 C 46.5 53.5 40.5 57.5 33.5 55.5 L 15 50.5 C 8.5 48.5 4.5 42.5 6.5 35.5 L 11.5 17.5 C 13.5 11.5 19.5 7.5 26 9.5 Z", eyes: { cx: 31, cy: 33, gap: 6.5, rx: 2.7, ry: 3.9 }, gaze: { maxX: 6, maxY: 5 } },
  shield: { color: "#da9832", path: "M 21 15 C 24 9.5 40 9.5 43 15 L 52 43 C 55 51 49 55.5 42 55.5 L 22 55.5 C 15 55.5 9 51 12 43 Z", eyes: { cx: 32, cy: 34.5, gap: 6.5, rx: 2.8, ry: 4 }, gaze: { maxX: 6.5, maxY: 4.5 } },
  flower: { color: "#da9832", path: "M 32 8 C 36 8 38 13 36 17 C 40 15 44 18 45 22 C 49 22 51 27 49 31 C 53 33 53 38 50 41 C 51 45 48 49 44 49 C 43 53 38 55 35 53 C 32 56 27 55 26 51 C 22 52 18 49 18 45 C 14 44 13 39 16 35 C 13 32 14 27 18 25 C 18 20 22 17 26 19 C 27 14 30 8 32 8 Z", eyes: { cx: 32, cy: 32, gap: 6, rx: 2.6, ry: 3.8 }, gaze: { maxX: 5, maxY: 4 } },
  spark: { color: "#da9832", path: "M 32 8 C 36 8 38 15 42 16 C 46 17 50 14 53 18 C 56 22 52 27 54 31 C 56 35 60 38 58 42 C 56 46 50 45 47 48 C 44 51 44 57 40 57 C 36 57 34 51 30 50 C 26 49 21 52 18 49 C 15 46 18 40 16 36 C 14 32 9 29 11 25 C 13 21 19 22 22 19 C 25 16 26 8 32 8 Z", eyes: { cx: 32, cy: 33, gap: 6, rx: 2.7, ry: 3.9 }, gaze: { maxX: 5, maxY: 4 } },
} as const satisfies Record<string, MascotSpec>;

export type MascotId = keyof typeof MASCOTS;
export const MASCOT_IDS = Object.keys(MASCOTS) as MascotId[];
export const mascotAvatar = (id: MascotId, color?: string): string => `mascot:${id}${color ? `:${color.toLowerCase()}` : ""}`;

/**
 * The mascot a bot gets while its owner has not picked an avatar, hashed from the bot id: stable
 * across reloads and devices, and different bots land on different silhouettes and colours, so a
 * group of default bots no longer looks like one bot repeated.
 */
export function defaultMascotId(seed: string | null | undefined): MascotId {
  const key = seed?.trim() ?? "";
  if (key === "") return "hex";
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return MASCOT_IDS[hash % 13] ?? "hex";
}

/** A bot's picked avatar, or the deterministic mascot it falls back to. */
export function botAvatarOf(
  bot:
    | {
        id?: string | null | undefined;
        name?: string | null | undefined;
        avatar?: string | null | undefined;
      }
    | null
    | undefined
): string | null {
  if (!bot) return null;
  const stored = bot.avatar?.trim() ?? "";
  if (stored !== "" && stored !== DEFAULT_BOT_AVATAR) return stored;
  return mascotAvatar(defaultMascotId(bot.id ?? bot.name));
}

export function mascotOf(avatar: string | null | undefined): MascotId | null {
  if (!avatar || avatar === DEFAULT_BOT_AVATAR) return "hex";
  const match = /^mascot:([a-z]+)(?::(#[0-9a-f]{6}))?$/i.exec(avatar);
  const id = match?.[1] ?? "";
  return Object.hasOwn(MASCOTS, id) ? (id as MascotId) : null;
}

/** Fallback accent for emoji avatars: the app's long-standing user bubble blue. */
export const DEFAULT_BOT_ACCENT = "#126fd4";
/** White text on the accent has to stay readable: darken bright mascot colours until it does. */
const MIN_CONTRAST_ON_WHITE = 3.5;

function luminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  const channel = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}

function contrastOnWhite(hex: string): number {
  return 1.05 / (luminance(hex) + 0.05);
}

function darken(hex: string, amount: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  const mix = (v: number) => Math.round(v * (1 - amount));
  const out = (mix((n >> 16) & 255) << 16) | (mix((n >> 8) & 255) << 8) | mix(n & 255);
  return `#${out.toString(16).padStart(6, "0")}`;
}

/** The mascot's own body colour, or null for an emoji avatar. */
export function mascotColor(avatar: string | null | undefined): string | null {
  const id = mascotOf(avatar);
  if (id === null) return null;
  return /^mascot:[a-z]+:(#[0-9a-f]{6})$/i.exec(avatar ?? "")?.[1]?.toLowerCase() ?? MASCOTS[id].color;
}

/**
 * A bot's theme colour for the owner's bubble and the primary composer button: the mascot colour,
 * deepened just enough that white text on it reads (orange #ee7a32 becomes an amber).
 */
export function mascotAccent(avatar: string | null | undefined): string {
  let color: string = mascotColor(avatar) ?? DEFAULT_BOT_ACCENT;
  for (let i = 0; i < 20 && contrastOnWhite(color) < MIN_CONTRAST_ON_WHITE; i++) {
    color = darken(color, 0.05);
  }
  return color;
}

/** Near-black accents (nerd, ink) vanish on a dark canvas; dark mode swaps them for a lifted grey. */
export function isInkAccent(color: string): boolean {
  return luminance(color) < 0.02;
}

const prefersReducedMotion = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const animatedMascots = new Set<SVGSVGElement>();
let blinkTimer: number | undefined;
let inactiveTimer: number | undefined;
let schedulerStarted = false;

function motionPaused(): boolean {
  return typeof document !== "undefined" &&
    (document.hidden || document.documentElement.classList.contains("mascot-motion-paused"));
}

function setMotionPaused(paused: boolean): void {
  if (typeof document === "undefined") return;
  document.documentElement.classList.toggle("mascot-motion-paused", paused);
}

function scheduleGlobalBlink(): void {
  if (blinkTimer !== undefined) clearTimeout(blinkTimer);
  blinkTimer = window.setTimeout(() => {
    blinkTimer = undefined;
    if (!motionPaused() && !prefersReducedMotion()) {
      const visible = [...animatedMascots].filter((svg) => {
        // A replying mascot's eyes are already moving with its face; it never blinked before either.
        if (!svg.isConnected || svg.classList.contains("is-replying")) return false;
        const box = svg.getBoundingClientRect();
        return box.bottom > 0 && box.right > 0 && box.top < window.innerHeight && box.left < window.innerWidth;
      });
      const target = visible[Math.floor(Math.random() * visible.length)];
      if (target) {
        target.classList.add("is-blinking");
        window.setTimeout(() => target.classList.remove("is-blinking"), 130);
      }
    }
    scheduleGlobalBlink();
  }, 3200 + Math.random() * 2400);
}

function startMascotScheduler(): void {
  if (schedulerStarted || typeof window === "undefined" || typeof document === "undefined") return;
  schedulerStarted = true;
  const onVisibility = (): void => {
    if (document.hidden) setMotionPaused(true);
    else if (inactiveTimer === undefined) setMotionPaused(false);
  };
  const onBlur = (): void => {
    if (inactiveTimer !== undefined) clearTimeout(inactiveTimer);
    inactiveTimer = window.setTimeout(() => setMotionPaused(true), 30_000);
    if (document.hidden) setMotionPaused(true);
  };
  const onFocus = (): void => {
    if (inactiveTimer !== undefined) clearTimeout(inactiveTimer);
    inactiveTimer = undefined;
    setMotionPaused(document.hidden);
  };
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("blur", onBlur);
  window.addEventListener("focus", onFocus);
  scheduleGlobalBlink();
}

function registerAnimatedMascot(svg: SVGSVGElement): () => void {
  startMascotScheduler();
  animatedMascots.add(svg);
  return () => {
    animatedMascots.delete(svg);
    svg.classList.remove("is-blinking");
  };
}

/**
 * The face layer: while the bot works, a random face from the mood's pool every few seconds, sprung from the current
 * geometry toward the new one at a fixed 120 Hz step. Writes attributes straight onto the two eye
 * paths, so React never re-renders per frame.
 */
const MascotEyes: React.FC<{ eyes: EyeSpec; mood: FaceMood; animated: boolean }> = ({ eyes, mood, animated }) => {
  const { cx, cy, gap, rx, ry, glasses, squint } = eyes;
  const base: ExpressionId = squint ? "squint" : "open";
  const left = cx - gap;
  const right = cx + gap;
  const lens = ry + 2.3;
  const geom = { cx, cy, gap, rx, ry };
  const leftRef = useRef<SVGPathElement>(null);
  const rightRef = useRef<SVGPathElement>(null);
  const spring = useRef<SpringState | null>(null);
  const target = useRef<number[]>(faceVector(EXPRESSIONS[base]));
  const current = useRef<ExpressionId>(base);
  const [first] = faceAttrs(target.current, geom);
  const second = faceAttrs(target.current, geom)[1];

  useEffect(() => {
    const paint = (v: readonly number[]) => {
      const attrs = faceAttrs(v, geom);
      [leftRef.current, rightRef.current].forEach((el, i) => {
        if (!el) return;
        el.setAttribute("d", attrs[i]!.d);
        el.setAttribute("fill-opacity", attrs[i]!.fillOpacity.toFixed(3));
        el.setAttribute("stroke-width", attrs[i]!.strokeWidth.toFixed(3));
      });
    };
    const reduced = !animated || prefersReducedMotion();
    const pool = poolFor(mood, base);
    let raf = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last = 0;
    let acc = 0;
    spring.current ??= { x: [...target.current], v: target.current.map(() => 0) };

    const tick = (now: number) => {
      const s = spring.current!;
      acc += Math.min(0.1, last ? (now - last) / 1000 : SPRING.dt);
      last = now;
      let done = false;
      while (acc >= SPRING.dt) {
        done = springStep(s, target.current);
        acc -= SPRING.dt;
      }
      paint(s.x);
      raf = done ? 0 : requestAnimationFrame(tick);
    };
    const show = (id: ExpressionId) => {
      current.current = id;
      target.current = faceVector(EXPRESSIONS[id]);
      if (reduced || typeof requestAnimationFrame !== "function") {
        spring.current = { x: [...target.current], v: target.current.map(() => 0) };
        paint(target.current);
        return;
      }
      if (!raf) { last = 0; acc = 0; raf = requestAnimationFrame(tick); }
    };
    const schedule = () => {
      const [lo, hi] = CADENCE[mood];
      timer = setTimeout(() => {
        show(pickNext(pool, current.current));
        schedule();
      }, (lo + Math.random() * (hi - lo)) * 1000);
    };

    // Faces change only while the bot works; an idle face holds still (a list of idle mascots each
    // springing a new face every few seconds kept the page busy at ~20 style+layout passes a second).
    const cycles = !reduced && mood !== "idle";
    show(cycles ? pool[0]! : base);
    if (cycles) schedule();
    return () => {
      if (raf) cancelAnimationFrame(raf);
      if (timer) clearTimeout(timer);
    };
    // geometry is fixed per mascot id
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mood, animated, base, cx, cy, gap, rx, ry]);

  return (
    <>
      {glasses ? (
        <g className="mascot-glasses" fill="none" stroke="#fff" strokeWidth="1.5" strokeLinecap="round">
          <circle cx={left} cy={cy} r={lens} />
          <circle cx={right} cy={cy} r={lens} />
          <path d={`M ${left + lens} ${cy} H ${right - lens}`} />
        </g>
      ) : null}
      {/* Blink squashes only this group, around the eyes' own centre. */}
      <g
        className="mascot-eyes"
        data-face={mood}
        style={{ transformOrigin: `${cx}px ${cy}px` }}
        fill="#fff"
        stroke="#fff"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path ref={leftRef} className="mascot-eye" d={first.d} fillOpacity={first.fillOpacity} strokeWidth={first.strokeWidth} />
        <path ref={rightRef} className="mascot-eye" d={second.d} fillOpacity={second.fillOpacity} strokeWidth={second.strokeWidth} />
      </g>
    </>
  );
};

export interface MascotProps {
  id: MascotId;
  color?: string | undefined;
  state?: TurnState | undefined;
  activity?: BotActivity | null | undefined;
  /** Breathing, blinking, hover look and backflip. Off = a still picture. */
  animated?: boolean;
  /** Bump this number to play one backflip (e.g. when a task finishes). 0/undefined = none. */
  flip?: number | undefined;
  /** Closest ancestor (CSS selector) whose hover also makes the mascot look, e.g. its chat row. */
  gazeScope?: string | undefined;
  className?: string;
}

export const Mascot: React.FC<MascotProps> = ({
  id,
  color,
  state,
  activity,
  animated = true,
  flip,
  gazeScope,
  className = "",
}) => {
  const svgRef = useRef<SVGSVGElement>(null);
  const gazeRef = useRef<SVGGElement>(null);
  const leanRef = useRef<SVGGElement>(null);
  const flipRef = useRef<SVGGElement>(null);
  const mascot: MascotSpec = MASCOTS[id] ?? MASCOTS.hex;

  useEffect(() => {
    const svg = svgRef.current;
    if (!animated || !svg) return;
    return registerAnimatedMascot(svg);
  }, [animated]);

  // Look at the pointer only while it is over this avatar (or its gazeScope row); others stay centred.
  const { maxX, maxY } = mascot.gaze;
  useEffect(() => {
    const host = svgRef.current;
    const gaze = gazeRef.current;
    if (!animated || !host || !gaze) return;
    const area = (gazeScope ? host.closest<HTMLElement>(gazeScope) : null) ?? host;
    return followPointer(host, gaze, leanRef.current, { maxX, maxY }, area);
  }, [animated, maxX, maxY, gazeScope]);

  // Backflip: on each bump of `flip`. The class lives on a group React never re-renders, so a
  // blink or state change mid-flip doesn't cut it short.
  useEffect(() => {
    if (animated && flip) playMascotFlip(flipRef.current);
  }, [animated, flip]);
  const onDoubleClick = animated ? () => playMascotFlip(flipRef.current) : undefined;

  // Offset each mascot's breathing phase so a list of avatars doesn't pulse in lockstep.
  const phaseDelay = `${-(Math.max(0, MASCOT_IDS.indexOf(id)) * 0.47).toFixed(2)}s`;
  const kind = activity?.kind ?? (state === "waiting_approval" ? "waiting_approval" : null);
  const isReplying = kind === "replying";
  const isThinking = kind === "thinking" || kind === "received";
  const isWaiting = kind === "waiting_approval" || kind === "waiting_input" || kind === "waiting_bot";

  const stateClass = isReplying
    ? "is-replying"
    : isThinking
      ? "is-thinking"
      : isWaiting
        ? "is-waiting"
        : "";
  const isBusyKind = state === "running" || kind !== null;
  const mood: FaceMood = isReplying ? "replying" : isThinking ? "thinking" : isWaiting ? "waiting" : isBusyKind ? "busy" : "idle";
  // Busy covers a running turn even before its first activity event arrives.
  const isBusy = state === "running" || kind !== null;
  const { cx, cy } = mascot.eyes;

  return (
    <svg
      ref={svgRef}
      className={`bot-mascot mascot-${id} ${stateClass} ${isBusy ? "is-busy" : ""} ${className}`}
      viewBox="0 0 64 64"
      aria-hidden="true"
      onDoubleClick={onDoubleClick}
    >
      {/* One transform per group, outermost first: backflip > hover lean > breathe/tremble >
          (shape, eye group sliding toward the pointer > eyes blinking). None overrides another. */}
      <g ref={flipRef} className="mascot-flip">
        <g ref={leanRef} className="mascot-lean">
          <g className="mascot-body" style={{ animationDelay: phaseDelay }}>
            <path className="mascot-shape" d={mascot.path} fill={color ?? mascot.color} />
            <g ref={gazeRef} className="mascot-gaze" style={{ transformOrigin: `${cx}px ${cy}px` }}>
              <MascotEyes eyes={mascot.eyes} mood={mood} animated={animated} />
            </g>
          </g>
        </g>
      </g>
    </svg>
  );
};

export interface BotAvatarProps {
  avatar?: string | null | undefined;
  state?: TurnState | undefined;
  activity?: BotActivity | null | undefined;
  animated?: boolean;
  flip?: number | undefined;
  gazeScope?: string | undefined;
  className?: string;
}

/** A bot's avatar: a mascot (the default), or the emoji the owner picked. */
export const BotAvatar: React.FC<BotAvatarProps> = ({
  avatar,
  state,
  activity,
  animated = true,
  flip,
  gazeScope,
  className = "",
}) => {
  const id = mascotOf(avatar);
  return id === null ? (
    <>{avatar}</>
  ) : (
    <Mascot
      id={id}
      color={mascotColor(avatar) ?? undefined}
      state={state}
      activity={activity}
      animated={animated}
      flip={flip}
      gazeScope={gazeScope}
      className={className}
    />
  );
};
