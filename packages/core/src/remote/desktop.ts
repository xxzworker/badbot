import { randomUUID } from "node:crypto";
import { defineTool, resizeImage, type AgentToolResult } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { throwIfAborted } from "../abort.js";
import type { TaskGrant } from "../exec/task-grant.js";
import {
  DESKTOP_PREAMBLE,
  SCREEN_CHECK_LINES,
  describeBlocker,
  inputGrantMissing,
  mergeScreenCheck,
  parseScreenCheck,
  screenGrantMissing,
  type ScreenCheck,
} from "./screen-check.js";
import { quotePosix } from "./ssh.js";
import { describeHosts, findHost, type SshHostInfo } from "./tool.js";

export const DESKTOP_TOOL_NAME = "desktop";
/** Long side of the screenshot the model sees; its coordinates are in this space. */
export const DESKTOP_MAX_SIDE = 1280;
export const DESKTOP_MAX_WAIT_MS = 30_000;
export const DESKTOP_MAX_HOLD_MS = 30_000;
export const DESKTOP_MAX_THEN = 9;

const MAC_SIZE = `osascript -l JavaScript -e 'ObjC.import("AppKit");var f=$.NSScreen.mainScreen.frame.size;f.width+" "+f.height'`;
/** Marks the end of the text lines a desktop call prints before its PNG. */
const PNG_MARK = "--pibot-png--";

export interface DesktopToolOptions {
  botId: string;
  listHosts: () => SshHostInfo[];
  /** SshManager.exec: binary-safe stdout, which a screenshot needs. */
  exec: (
    id: string,
    command: string,
    options: { timeout?: number; signal?: AbortSignal },
  ) => Promise<{ stdout: Buffer; stderr: Buffer; exitCode: number | null }>;
  /** The helper's task approval: one card per computer, single cards for quitting and closing. */
  grant?: TaskGrant;
  /** Each screenshot as the model saw it (base64), and whose screen it is, so the owner can watch. */
  onScreen?: (image: { data: string; mimeType: string }, host: { id: string; name: string }) => void;
}

interface Backend {
  os: "linux" | "mac";
  /** Shell command that writes a PNG of the whole screen to stdout. */
  shot: string;
  /** Input-coordinate size of the screen (points on macOS, pixels on X11). */
  width: number;
  height: number;
  /** The screen as last seen: grants, lock and any system dialog. */
  check: ScreenCheck;
}

type Step = Record<string, unknown>;

function parseSize(text: string): { width: number; height: number } | undefined {
  const match = /^\s*(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s*$/.exec(text);
  if (match === null) return undefined;
  const width = Math.round(Number(match[1]));
  const height = Math.round(Number(match[2]));
  return width > 0 && height > 0 ? { width, height } : undefined;
}

/** The model's coordinate space: the screen scaled so its long side fits DESKTOP_MAX_SIDE. */
export function coordinateSpace(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, DESKTOP_MAX_SIDE / Math.max(width, height));
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

/**
 * Run a desktop script under a name that marks it, so it can be killed. Dropping the local ssh
 * does not stop a remote command: without this, the steps left in a `then` (and a long wait)
 * keep clicking after the owner pressed stop.
 */
export function stoppableScript(script: string, mark: string): string {
  return `exec sh -c ${quotePosix(script)} ${quotePosix(mark)}`;
}

/** Kills the script running under `mark`; the bracket keeps this command from matching itself. */
export function stopScriptCommand(mark: string): string {
  return `pkill -f ${quotePosix(`[${mark.slice(0, 1)}]${mark.slice(1)}`)} || true`;
}

/** Tools, screen size, grants and dialogs in one round trip. */
async function probe(host: SshHostInfo, options: DesktopToolOptions, signal?: AbortSignal): Promise<Backend> {
  const script = [
    DESKTOP_PREAMBLE,
    'os=$(uname -s); echo "os:$os"',
    'for t in xdotool import scrot cliclick; do command -v "$t" >/dev/null 2>&1 && echo "has:$t"; done',
    `if [ "$os" = Darwin ]; then echo "size:$(${MAC_SIZE} 2>&1)"; elif command -v xdotool >/dev/null 2>&1; then echo "size:$(xdotool getdisplaygeometry 2>&1)"; fi`,
    SCREEN_CHECK_LINES,
    "true",
  ].join("\n");
  const result = await options.exec(host.id, script, { timeout: 30, ...(signal === undefined ? {} : { signal }) });
  const output = result.stdout.toString("utf8");
  const lines = output.split("\n").map((line) => line.trim());
  const check = parseScreenCheck(output);
  const has = new Set(lines.filter((line) => line.startsWith("has:")).map((line) => line.slice(4)));
  const sizeText = lines.find((line) => line.startsWith("size:"))?.slice(5) ?? "";
  if (check.os === "Darwin") {
    const size = parseSize(sizeText);
    if (size === undefined) throw new Error(`读不到 ${host.name} 的屏幕大小：要先在那台 Mac 上登录图形桌面。`);
    // A missing tool and a missing grant have different fixes; name each one that applies.
    const problems = [
      ...(has.has("cliclick") ? [] : [`${host.name} 没装 cliclick：在那台 Mac 上运行 brew install cliclick。`]),
      ...(check.screen === false ? [screenGrantMissing(host.name)] : []),
    ];
    if (problems.length > 0) {
      if (check.input === false) problems.push(inputGrantMissing(host.name));
      throw new Error(problems.join("\n"));
    }
    return { os: "mac", shot: 'd=$(mktemp -d); screencapture -x -t png "$d/s.png"; cat "$d/s.png"; rm -rf "$d"', ...size, check };
  }
  if (check.os === "Linux") {
    const shot = has.has("import")
      ? "import -window root png:-"
      : has.has("scrot") ? 'd=$(mktemp -d); scrot "$d/s.png"; cat "$d/s.png"; rm -rf "$d"' : undefined;
    if (!has.has("xdotool") || shot === undefined) {
      throw new Error(`${host.name} 缺少桌面操作工具，请在那台电脑上安装 xdotool 和 ImageMagick（或 scrot），如 sudo apt install xdotool imagemagick。`);
    }
    const size = parseSize(sizeText);
    if (size === undefined) {
      throw new Error(`连不上 ${host.name} 的图形桌面（DISPLAY 默认 :0）：要有人登录 X11 桌面，必要时在那台电脑的 ~/.bashrc 开头设好 DISPLAY 和 XAUTHORITY。`);
    }
    return { os: "linux", shot, ...size, check };
  }
  throw new Error(`${host.name} 不是 Linux 或 macOS，暂不支持桌面操作`);
}

function text(step: Step, key: string): string {
  const value = step[key];
  return typeof value === "string" ? value.trim() : "";
}

function integer(step: Step, key: string, fallback: number, min: number, max: number, label: string): number {
  const value = step[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${label} 必须是数字`);
  const rounded = Math.round(value);
  if (rounded < min || rounded > max) throw new Error(`${label} 要在 ${String(min)} 到 ${String(max)} 之间`);
  return rounded;
}

/** Maps a point from the screenshot space to real screen coordinates. */
function point(step: Step, xKey: string, yKey: string, backend: Backend): { x: number; y: number } {
  const space = coordinateSpace(backend.width, backend.height);
  const x = step[xKey];
  const y = step[yKey];
  if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error(`需要坐标 ${xKey}、${yKey}`);
  }
  if (x < 0 || y < 0 || x > space.width || y > space.height) {
    throw new Error(`坐标超出截图范围（${String(space.width)}×${String(space.height)}），按最新截图重新取坐标`);
  }
  const scale = (value: number, from: number, to: number): number => Math.min(to - 1, Math.max(0, Math.round((value * to) / from)));
  return { x: scale(x, space.width, backend.width), y: scale(y, space.height, backend.height) };
}

const LINUX_KEYS: Record<string, string> = {
  enter: "Return", return: "Return", esc: "Escape", escape: "Escape", tab: "Tab", space: "space",
  backspace: "BackSpace", delete: "Delete", del: "Delete", up: "Up", down: "Down", left: "Left", right: "Right",
  home: "Home", end: "End", pageup: "Page_Up", page_up: "Page_Up", pagedown: "Page_Down", page_down: "Page_Down",
  ctrl: "ctrl", control: "ctrl", alt: "alt", option: "alt", shift: "shift",
  super: "super", cmd: "super", command: "super", win: "super", meta: "super",
};
const MAC_KEYS: Record<string, string> = {
  enter: "return", return: "return", esc: "esc", escape: "esc", tab: "tab", space: "space",
  backspace: "delete", delete: "fwd-delete", del: "fwd-delete", up: "arrow-up", down: "arrow-down",
  left: "arrow-left", right: "arrow-right", home: "home", end: "end",
  pageup: "page-up", page_up: "page-up", pagedown: "page-down", page_down: "page-down",
};
const MAC_MODIFIERS: Record<string, string> = {
  ctrl: "ctrl", control: "ctrl", alt: "alt", option: "alt", shift: "shift", fn: "fn",
  cmd: "cmd", command: "cmd", super: "cmd", win: "cmd", meta: "cmd",
};
/** CGEvent modifier flags, for scrolls, which cliclick cannot hold a key across. */
const MAC_MODIFIER_FLAGS: Record<string, number> = { shift: 0x0002_0000, ctrl: 0x0004_0000, alt: 0x0008_0000, cmd: 0x0010_0000 };
const LINUX_MODIFIERS = new Set(["ctrl", "alt", "shift", "super"]);
const MODIFIER_ACTIONS = new Set(["click", "drag", "scroll"]);

/** `modifiers: "ctrl+shift"` → the names this OS holds down; only click, drag and scroll take them. */
function modifiers(step: Step, os: Backend["os"]): string[] {
  const raw = text(step, "modifiers");
  if (raw === "") return [];
  const parts = raw.split("+").map((part) => part.trim().toLowerCase()).filter((part) => part !== "");
  if (parts.length === 0) throw new Error("modifiers 写成 shift、ctrl+shift 这样的组合");
  return parts.map((part) => {
    if (os === "linux") {
      const name = LINUX_KEYS[part];
      if (name === undefined || !LINUX_MODIFIERS.has(name)) throw new Error(`不认识的修饰键：${part}`);
      return name;
    }
    const name = MAC_MODIFIERS[part];
    if (name === undefined) throw new Error(`不认识的修饰键：${part}`);
    return name;
  });
}

const CHORD_NAMES: Record<string, string> = {
  command: "cmd", super: "cmd", win: "cmd", meta: "cmd", control: "ctrl", option: "alt",
  del: "delete", backspace: "delete", escape: "esc",
};
const MODIFIER_ORDER = ["ctrl", "alt", "shift", "cmd"];
/** Chords that quit an app, close a window or delete, in canonical form; they ask every time. */
const CLOSING_CHORDS = new Set([
  "cmd+q", "cmd+w", "cmd+delete", "shift+cmd+delete", "alt+cmd+esc",
  "ctrl+q", "ctrl+w", "alt+f4", "shift+delete", "ctrl+alt+delete", "ctrl+shift+delete",
]);

/** A chord that quits, closes or deletes → the reason shown on its card; else undefined. */
export function closingChord(keys: string): string | undefined {
  const parts = keys.toLowerCase().split("+").map((part) => part.trim()).filter((part) => part !== "");
  const named = parts.map((part) => CHORD_NAMES[part] ?? part);
  const mods = MODIFIER_ORDER.filter((name) => named.slice(0, -1).includes(name));
  const chord = [...mods, named[named.length - 1] ?? ""].join("+");
  return CLOSING_CHORDS.has(chord) ? `关窗口、退出或删除：${keys.trim()}` : undefined;
}

const ENTER_KEYS = new Set(["return", "enter", "kp_enter"]);
const TYPED_PREVIEW_CHARS = 40;

/**
 * Typed text, then Return: in a chat box or a mail field that sends it, and neither step names
 * a word the grant could check. So a Return (any chord but shift+Return, a new line in chat apps)
 * right after text was typed asks every time, and so does text that carries its own line break.
 * A Return with nothing typed since the last click (a dialog's default button) does not ask.
 */
function sendsTyped(step: Step, typed: string | undefined): string | undefined {
  const action = text(step, "action");
  const preview = (value: string): string => {
    const flat = value.replace(/\s+/g, " ").trim();
    return flat.length > TYPED_PREVIEW_CHARS ? `${flat.slice(0, TYPED_PREVIEW_CHARS)}…` : flat;
  };
  if (action === "type") {
    const value = typeof step["text"] === "string" ? step["text"] : "";
    return /[\r\n]/.test(value) ? `文字里带回车，可能发出：「${preview(value)}」` : undefined;
  }
  if (action !== "key" || typed === undefined) return undefined;
  const parts = text(step, "keys").toLowerCase().split("+").map((part) => part.trim());
  if (!ENTER_KEYS.has(parts[parts.length - 1] ?? "") || parts.includes("shift")) return undefined;
  return `输入文字后回车，可能发出：「${preview(typed)}」`;
}

function keyCommand(chord: string, os: Backend["os"]): string {
  const parts = chord.split("+").map((part) => part.trim()).filter((part) => part !== "");
  if (parts.length === 0 || parts.some((part) => !/^[A-Za-z0-9_\-]+$/.test(part) && part.length !== 1)) {
    throw new Error("keys 写成 ctrl+a、Return 这样的组合键");
  }
  if (os === "linux") {
    const mapped = parts.map((part) => LINUX_KEYS[part.toLowerCase()] ?? (/^f\d{1,2}$/i.test(part) ? part.toUpperCase() : part));
    return `xdotool key -- ${quotePosix(mapped.join("+"))}`;
  }
  const last = parts[parts.length - 1] ?? "";
  const modifiers = parts.slice(0, -1).map((part) => {
    const name = MAC_MODIFIERS[part.toLowerCase()];
    if (name === undefined) throw new Error(`不认识的修饰键：${part}`);
    return name;
  });
  const named = MAC_KEYS[last.toLowerCase()] ?? (/^f\d{1,2}$/i.test(last) ? last.toLowerCase() : undefined);
  if (named === undefined && last.length !== 1) throw new Error(`不认识的按键：${last}`);
  const press = named === undefined ? quotePosix(`t:${last}`) : `kp:${named}`;
  const down = modifiers.map((name) => `kd:${name}`);
  const up = modifiers.map((name) => `ku:${name}`);
  return ["cliclick", ...down, press, ...up].join(" ");
}

const LINUX_BUTTONS: Record<string, number> = { left: 1, middle: 2, right: 3 };
const SCROLL_DIRECTIONS = new Set(["up", "down", "left", "right"]);
const LINUX_SCROLL: Record<string, number> = { up: 4, down: 5, left: 6, right: 7 };

/** Shell lines for one step; also used for the follow-up `then` steps. */
function stepCommands(step: Step, backend: Backend, allowed: ReadonlySet<string>): string[] {
  const action = text(step, "action");
  if (!allowed.has(action)) throw new Error(`action 只能是 ${[...allowed].join("、")}`);
  const mac = backend.os === "mac";
  const mods = modifiers(step, backend.os);
  if (mods.length > 0 && !MODIFIER_ACTIONS.has(action)) throw new Error("modifiers 只能用于 click、drag、scroll");
  /** cliclick holds keys with kd:/ku: around the action; xdotool needs its own lines. */
  const down = mods.map((name) => (mac ? `kd:${name}` : `xdotool keydown ${name}`));
  const up = mods.map((name) => (mac ? `ku:${name}` : `xdotool keyup ${name}`));
  const around = (lines: string[]): string[] => (mac ? [`${["cliclick", ...down, ...lines, ...up].join(" ")}`] : [...down, ...lines, ...up]);
  switch (action) {
    case "screenshot":
      return [];
    case "wait": {
      const ms = integer(step, "ms", 1000, 0, DESKTOP_MAX_WAIT_MS, "ms");
      return [`sleep ${(ms / 1000).toFixed(3)}`];
    }
    case "move": {
      const { x, y } = point(step, "x", "y", backend);
      return [mac ? `cliclick m:${String(x)},${String(y)}` : `xdotool mousemove ${String(x)} ${String(y)}`];
    }
    case "click": {
      const { x, y } = point(step, "x", "y", backend);
      const button = text(step, "button") || "left";
      if (LINUX_BUTTONS[button] === undefined) throw new Error("button 只能是 left、right 或 middle");
      const count = integer(step, "count", 1, 1, 3, "count");
      const holdMs = integer(step, "holdMs", 0, 0, DESKTOP_MAX_HOLD_MS, "holdMs");
      if (holdMs > 0 && (count > 1 || mods.length > 0)) throw new Error("按住（holdMs）不能和 count、modifiers 一起用");
      const at = `${String(x)},${String(y)}`;
      if (!mac) {
        const id = String(LINUX_BUTTONS[button]);
        return around(holdMs > 0
          ? [`xdotool mousemove ${String(x)} ${String(y)} mousedown ${id} sleep ${(holdMs / 1000).toFixed(3)} mouseup ${id}`]
          : [`xdotool mousemove ${String(x)} ${String(y)} click --repeat ${String(count)} ${id}`]);
      }
      if (button === "middle") throw new Error("macOS 上不支持中键点击");
      if (holdMs > 0) {
        if (button !== "left") throw new Error("macOS 上按住只支持左键");
        return around([`dd:${at} w:${String(holdMs)} du:${at}`]);
      }
      if (button === "right") return around(Array.from({ length: count }, () => `rc:${at}`));
      return around([`${["c", "dc", "tc"][count - 1] ?? "c"}:${at}`]);
    }
    case "drag": {
      const from = point(step, "x", "y", backend);
      const to = point(step, "x2", "y2", backend);
      return around(mac
        ? [`dd:${String(from.x)},${String(from.y)} w:100 dm:${String(to.x)},${String(to.y)} w:100 du:${String(to.x)},${String(to.y)}`]
        : [`xdotool mousemove ${String(from.x)} ${String(from.y)} mousedown 1 sleep 0.1 mousemove ${String(to.x)} ${String(to.y)} sleep 0.1 mouseup 1`]);
    }
    case "type": {
      const value = typeof step["text"] === "string" ? step["text"] : "";
      if (value === "") throw new Error("action=type 需要 text");
      return [mac ? `cliclick -w 20 ${quotePosix(`t:${value}`)}` : `xdotool type --delay 12 -- ${quotePosix(value)}`];
    }
    case "key": {
      const keys = text(step, "keys");
      if (keys === "") throw new Error("action=key 需要 keys");
      return [keyCommand(keys, backend.os)];
    }
    case "scroll": {
      const direction = text(step, "direction") || "down";
      if (!SCROLL_DIRECTIONS.has(direction)) throw new Error("direction 只能是 up、down、left 或 right");
      const amount = integer(step, "amount", 3, 1, 30, "amount");
      const lines: string[] = [];
      if (step["x"] !== undefined || step["y"] !== undefined) {
        const { x, y } = point(step, "x", "y", backend);
        lines.push(mac ? `cliclick m:${String(x)},${String(y)}` : `xdotool mousemove ${String(x)} ${String(y)}`);
      }
      if (!mac) {
        return [...lines, ...around([`xdotool click --repeat ${String(amount)} ${String(LINUX_SCROLL[direction])}`])];
      }
      const dy = direction === "up" ? amount : direction === "down" ? -amount : 0;
      const dx = direction === "left" ? amount : direction === "right" ? -amount : 0;
      const event = `$.CGEventCreateScrollWheelEvent($(),1,2,${String(dy)},${String(dx)})`;
      if (mods.length === 0) {
        lines.push(`osascript -l JavaScript -e 'ObjC.import("CoreGraphics");$.CGEventPost(0,${event})'`);
        return lines;
      }
      const flags = mods.map((name) => {
        const flag = MAC_MODIFIER_FLAGS[name];
        if (flag === undefined) throw new Error(`滚动时 modifiers 不支持 ${name}`);
        return flag;
      });
      const flagSum = flags.reduce((sum, flag) => sum + flag, 0);
      lines.push(`osascript -l JavaScript -e 'ObjC.import("CoreGraphics");var e=${event};$.CGEventSetFlags(e,${String(flagSum)});$.CGEventPost(0,e)'`);
      return lines;
    }
    default:
      throw new Error(`action 只能是 ${[...allowed].join("、")}`);
  }
}

const ACTIONS = new Set(["screenshot", "click", "move", "drag", "type", "key", "scroll", "wait"]);
const THEN_ACTIONS = new Set(["move", "scroll", "wait"]);
/** Actions that send input; screenshot and wait only look. */
const INPUT_ACTIONS = new Set(["click", "move", "drag", "type", "key", "scroll"]);

/** Why input cannot go to this screen now: no input grant, a system dialog, or a lock. */
function blocker(host: string, backend: Backend): string | undefined {
  if (backend.os === "mac" && backend.check.input === false) return inputGrantMissing(host);
  const reason = describeBlocker(host, backend.check);
  return reason === undefined ? undefined : `${reason}。这一步没有执行。`;
}

/** Seconds the call spends sleeping: waits plus the press-and-hold of a click. */
function blockingSeconds(steps: readonly Step[]): number {
  return steps.reduce((sum, step) => {
    const action = text(step, "action");
    if (action === "wait" && typeof step["ms"] === "number") return sum + step["ms"] / 1000;
    if (action === "click" && typeof step["holdMs"] === "number") return sum + step["holdMs"] / 1000;
    return sum;
  }, 0);
}

const stepFields = {
  x: Type.Optional(Type.Number({ description: "截图坐标 x" })),
  y: Type.Optional(Type.Number({ description: "截图坐标 y" })),
  direction: Type.Optional(Type.String({ description: "scroll：up、down、left、right" })),
  amount: Type.Optional(Type.Number({ description: "scroll 格数，默认 3" })),
  ms: Type.Optional(Type.Number({ description: "wait 毫秒，最多 30000" })),
  modifiers: Type.Optional(Type.String({ description: "click、drag、scroll 时按住，如 shift、ctrl+shift" })),
};

/**
 * Computer use over the existing ssh transport: one action (plus a few follow-up moves, scrolls
 * or waits), then one screenshot of the result. X11 hosts use xdotool, macOS uses cliclick.
 */
export function createDesktopTool(options: DesktopToolOptions) {
  const backends = new Map<string, Backend>();
  /** Text typed on each computer since the last click or drag there; keys and looks keep it. */
  const typed = new Map<string, string>();
  return defineTool({
    name: DESKTOP_TOOL_NAME,
    label: "远程桌面",
    description:
      "操作远程电脑的桌面，每次返回一张操作后的截图，坐标按截图算。click、drag 必须写 target。then 可接最多 9 步 move/scroll/wait。" +
      "操作后会自动等一下再截图，别为等画面加 wait；换掉输入框里的旧字先 key ctrl+a 再 BackSpace。" +
      "drag 用于滚动条、滑块、拖选、挪开挡住的窗口。",
    parameters: Type.Object({
      host: Type.String({ description: "电脑的 id 或名称" }),
      action: Type.String({ description: "screenshot、click、move、drag、type、key、scroll 或 wait" }),
      target: Type.Optional(Type.String({ description: "点什么、为什么，如「保存按钮：保存草稿」" })),
      ...stepFields,
      x2: Type.Optional(Type.Number({ description: "drag 终点 x" })),
      y2: Type.Optional(Type.Number({ description: "drag 终点 y" })),
      button: Type.Optional(Type.String({ description: "left（默认）、right、middle" })),
      count: Type.Optional(Type.Number({ description: "点击次数 1-3" })),
      holdMs: Type.Optional(Type.Number({ description: "按住毫秒数，最多 30000，重试时按更久" })),
      text: Type.Optional(Type.String({ description: "type 要输入的文字" })),
      keys: Type.Optional(Type.String({ description: "key 组合键，如 ctrl+a、Return" })),
      then: Type.Optional(Type.Array(
        Type.Object({ action: Type.String({ description: "move、scroll 或 wait" }), ...stepFields }),
        { maxItems: DESKTOP_MAX_THEN },
      )),
    }),
    async execute(_toolCallId, params, signal): Promise<AgentToolResult<{ text: string } & Record<string, unknown>>> {
      throwIfAborted(signal);
      const hosts = options.listHosts();
      const host = findHost(hosts, params.host);
      if (host === undefined) {
        const known = describeHosts(hosts);
        throw new Error(known === "" ? "还没有配置远程电脑。" : `没有这台电脑，可用的是：${known}`);
      }
      if ((params.action === "click" || params.action === "drag") && (params.target ?? "").trim().length < 2) {
        throw new Error(`${params.action} 要写 target：点的是什么、为什么`);
      }
      const then: Step[] = params.then ?? [];
      if (then.length > DESKTOP_MAX_THEN) throw new Error(`then 最多 ${String(DESKTOP_MAX_THEN)} 步`);
      const main: Step = params;
      const touches = [main, ...then].some((step) => INPUT_ACTIONS.has(text(step, "action")));
      let backend = backends.get(host.id);
      // A grant given or a dialog answered since the last look counts: look again before refusing.
      if (backend === undefined || (touches && blocker(host.name, backend) !== undefined)) {
        backend = await probe(host, options, signal);
        backends.set(host.id, backend);
      }
      const refusal = touches ? blocker(host.name, backend) : undefined;
      if (refusal !== undefined) throw new Error(refusal);
      const current = backend;
      // Validate every step before anything runs on the remote desktop.
      const actions = [
        ...stepCommands(main, current, ACTIONS),
        ...then.flatMap((step) => stepCommands(step, current, THEN_ACTIONS)),
      ];
      const target = text(main, "target");
      const irreversible = (params.action === "key" ? closingChord(text(main, "keys")) : undefined) ?? sendsTyped(main, typed.get(host.id));
      await options.grant?.ensure(
        {
          place: host.name,
          detail: `${target === "" ? "" : `${target}\n`}${actions.length === 0 ? "screenshot" : actions.join("\n")}`,
          ...(target === "" ? {} : { subject: target }),
          ...(irreversible === undefined ? {} : { irreversible }),
        },
        signal,
      );
      if (params.action === "type") typed.set(host.id, params.text ?? "");
      else if (params.action === "click" || params.action === "drag" || (params.action === "key" && irreversible !== undefined)) typed.delete(host.id);
      if (signal?.aborted) throw new Error("aborted");
      const size = backend.os === "mac" ? MAC_SIZE : "xdotool getdisplaygeometry";
      const script = [
        DESKTOP_PREAMBLE,
        "set -e",
        ...(actions.length === 0 ? [] : ["{", ...actions, "} >&2", "sleep 0.4"]),
        size,
        // What the step brought up: a permission prompt or a password box is a person's job.
        `os=${backend.os === "mac" ? "Darwin" : "Linux"}`,
        SCREEN_CHECK_LINES,
        `echo ${PNG_MARK}`,
        backend.shot,
      ].join("\n");
      const waited = blockingSeconds([main, ...then]);
      const mark = `pibot-desktop-${randomUUID()}`;
      let result: Awaited<ReturnType<DesktopToolOptions["exec"]>>;
      try {
        result = await options.exec(host.id, stoppableScript(script, mark), {
          timeout: Math.ceil(60 + waited),
          ...(signal === undefined ? {} : { signal }),
        });
      } catch (error) {
        // Stopped or timed out: the remote script may still be running its steps.
        void options.exec(host.id, stopScriptCommand(mark), { timeout: 10 }).catch(() => undefined);
        throw error;
      }
      if (signal?.aborted) {
        void options.exec(host.id, stopScriptCommand(mark), { timeout: 10 }).catch(() => undefined);
        throw new Error("aborted");
      }
      const end = result.stdout.indexOf(`\n${PNG_MARK}\n`);
      const head = end < 0 ? "" : result.stdout.subarray(0, end).toString("utf8");
      const header = parseSize(head.split("\n")[0] ?? "");
      const png = end < 0 ? Buffer.alloc(0) : result.stdout.subarray(end + PNG_MARK.length + 2);
      if (result.exitCode !== 0 || header === undefined || png.subarray(0, 4).toString("latin1") !== "\x89PNG") {
        // Look again so the error names the cause (a grant taken away, the desktop logged out).
        backends.delete(host.id);
        if (backend.os === "mac") await probe(host, options, signal);
        const stderr = result.stderr.toString("utf8").trim().slice(-300);
        throw new Error(`桌面操作失败${stderr === "" ? "" : `：${stderr}`}`);
      }
      backend.check = mergeScreenCheck(backend.check, parseScreenCheck(head));
      // The screen can change resolution; the next call maps coordinates with the new size.
      backend.width = header.width;
      backend.height = header.height;
      const space = coordinateSpace(header.width, header.height);
      const resized = await resizeImage(new Uint8Array(png), "image/png", { maxWidth: space.width, maxHeight: space.height });
      if (resized === null) throw new Error("截图太大，压缩失败");
      options.onScreen?.({ data: resized.data, mimeType: resized.mimeType }, { id: host.id, name: host.name });
      const blocked = describeBlocker(host.name, backend.check);
      const note =
        `${host.name} 当前屏幕，截图 ${String(space.width)}×${String(space.height)}，坐标按这张图算（左上角 0,0）` +
        (blocked === undefined ? "" : `\n${blocked}。现在就停下，把这件事报告给主人，处理好之前不能再点或输入。`);
      return {
        content: [
          { type: "text", text: note },
          { type: "image", data: resized.data, mimeType: resized.mimeType },
        ],
        details: { text: note, host: host.id, action: params.action },
      };
    },
  });
}
