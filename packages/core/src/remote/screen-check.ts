/**
 * What a remote screen can and cannot do right now, read without touching it: whether this ssh
 * session may capture the screen and send input (two separate macOS privacy grants), whether
 * the screen is locked, and whether a system dialog that only a person may answer is up.
 *
 * Window owners are readable without the screen-recording grant (titles are not), so dialogs are
 * recognised by the process that draws them. pibot never answers these dialogs: it reports them.
 */

/** Non-login ssh shells often miss Homebrew; X11 tools need a display. */
export const DESKTOP_PREAMBLE = 'export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"; export DISPLAY="${DISPLAY:-:0}"';

/** macOS processes that draw permission, password and trust prompts → what to call them. */
const MAC_DIALOGS: Record<string, string> = {
  UserNotificationCenter: "系统提示框（多半是「是否允许……」的权限请求）",
  universalAccessAuthWarn: "辅助功能授权请求",
  SecurityAgent: "要输入密码的系统对话框",
  coreautha: "触控 ID 或密码验证",
  CoreServicesUIAgent: "打开 App 前的安全确认",
};
/** X11 WM_CLASS fragments of the same kind of prompt. */
const LINUX_DIALOGS: Array<[RegExp, string]> = [
  [/polkit/i, "系统授权（polkit）对话框"],
  [/gcr-prompter/i, "钥匙环密码框"],
  [/pinentry|askpass/i, "密码输入框"],
];

/**
 * JXA, kept free of single quotes so it can sit inside '...'. The two preflights never prompt.
 * bindFunction reaches the C calls JXA does not bridge; each is guarded so an old macOS just
 * leaves its line out.
 */
const MAC_CHECK_JS = [
  'ObjC.import("AppKit");',
  "var out = [];",
  'try { ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]); out.push("screen:" + ($.CGPreflightScreenCaptureAccess() ? 1 : 0)); } catch (e) {}',
  'try { ObjC.bindFunction("AXIsProcessTrusted", ["bool", []]); out.push("input:" + ($.AXIsProcessTrusted() ? 1 : 0)); } catch (e) {}',
  "try { var s = ObjC.deepUnwrap(ObjC.castRefToObject($.CGSessionCopyCurrentDictionary())) || {};",
  '  out.push("locked:" + (s.CGSSessionScreenIsLocked ? 1 : 0)); } catch (e) {}',
  `var wanted = ${JSON.stringify(Object.keys(MAC_DIALOGS))};`,
  "try { var list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0))) || [];",
  "  for (var i = 0; i < list.length; i++) {",
  "    var app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(list[i].kCGWindowOwnerPID);",
  '    var url = app.isNil() ? null : app.executableURL; var exe = url === null || url.isNil() ? "" : ObjC.unwrap(url.lastPathComponent);',
  '    if (wanted.indexOf(exe) >= 0) out.push("dialog:" + list[i].kCGWindowNumber + " " + exe);',
  "  } } catch (e) {}",
  'out.join("\\n")',
].join("\n");

/** Shell lines that print the check for the OS in `$os`; they never fail. */
export const SCREEN_CHECK_LINES = [
  `if [ "$os" = Darwin ]; then osascript -l JavaScript -e '${MAC_CHECK_JS}' 2>/dev/null || true;`,
  "elif command -v xprop >/dev/null 2>&1; then",
  "  for w in $(xprop -root _NET_CLIENT_LIST 2>/dev/null | sed -n 's/.*# //p' | tr -d ,); do",
  "    c=$(xprop -id \"$w\" WM_CLASS 2>/dev/null | sed -n 's/^WM_CLASS[^=]*= //p' | tr -d '\"' | tr -d ' ')",
  `    case "$c" in *[Pp]olkit*|*gcr-prompter*|*pinentry*|*askpass*) echo "dialog:$w $c";; esac`,
  "  done",
  "fi",
].join("\n");

/** A standalone check: the OS line, then the lines above. */
export const SCREEN_CHECK_SCRIPT = [DESKTOP_PREAMBLE, 'os=$(uname -s); echo "os:$os"', SCREEN_CHECK_LINES, "true"].join("\n");

export interface ScreenDialog {
  /** The window id, to tell a new dialog from one that was already up. */
  id: string;
  label: string;
}

export interface ScreenCheck {
  os: string;
  /** Undefined where the system has no such grant or did not say. */
  screen?: boolean;
  input?: boolean;
  locked?: boolean;
  dialogs: ScreenDialog[];
}

function labelOf(source: string): string | undefined {
  const mac = MAC_DIALOGS[source];
  if (mac !== undefined) return mac;
  return LINUX_DIALOGS.find(([pattern]) => pattern.test(source))?.[1];
}

/** Reads the check out of any output that carries its lines (a probe prints more around them). */
export function parseScreenCheck(text: string): ScreenCheck {
  const check: ScreenCheck = { os: "", dialogs: [] };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon);
    const value = line.slice(colon + 1).trim();
    if (key === "os") check.os = value;
    else if (key === "screen") check.screen = value === "1";
    else if (key === "input") check.input = value === "1";
    else if (key === "locked") check.locked = value === "1";
    else if (key === "dialog") {
      const space = value.indexOf(" ");
      const id = space < 0 ? value : value.slice(0, space);
      const label = labelOf(space < 0 ? "" : value.slice(space + 1));
      if (id !== "" && label !== undefined && !check.dialogs.some((dialog) => dialog.label === label && dialog.id === id)) {
        check.dialogs.push({ id, label });
      }
    }
  }
  return check;
}

/** A later look over an earlier one; what the later one did not say stays as it was. */
export function mergeScreenCheck(before: ScreenCheck, after: ScreenCheck): ScreenCheck {
  const merged: ScreenCheck = { os: after.os === "" ? before.os : after.os, dialogs: after.dialogs };
  for (const key of ["screen", "input", "locked"] as const) {
    const value = after[key] ?? before[key];
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

/** Dialogs in `after` that were not up in `before`. */
export function newDialogs(before: ScreenCheck, after: ScreenCheck): ScreenDialog[] {
  const seen = new Set(before.dialogs.map((dialog) => dialog.id));
  return after.dialogs.filter((dialog) => !seen.has(dialog.id));
}

function where(host: string, place: string): string {
  return (
    `要有人在 ${host} 上打开「系统设置 → 隐私与安全性」的${place}，打开 sshd-keygen-wrapper` +
    "（列表里没有就点 +，按 ⌘⇧G 输入 /usr/libexec/sshd-keygen-wrapper）。"
  );
}

/** The grant to capture the screen over ssh is missing. */
export function screenGrantMissing(host: string): string {
  return `${host} 的远程登录没有「录屏」权限，截不了图：${where(host, "「录屏与系统录音」（旧系统叫「屏幕录制」）")}`;
}

/** The grant to send clicks and keys over ssh is missing; the screen itself can still be seen. */
export function inputGrantMissing(host: string): string {
  return `${host} 的远程登录没有「辅助功能」权限，点击和按键不会生效：${where(host, "「辅助功能」")}`;
}

/** The dialogs, by what they are, as one sentence the owner can act on. */
export function describeDialogs(host: string, dialogs: readonly ScreenDialog[]): string {
  const labels = [...new Set(dialogs.map((dialog) => dialog.label))].join("、");
  return `${host} 的屏幕上弹出了${labels}，只能由主人在那台电脑上处理，不要替主人点`;
}

/** Why input must wait for a person, or undefined when the screen is free. */
export function describeBlocker(host: string, check: ScreenCheck): string | undefined {
  if (check.dialogs.length > 0) return describeDialogs(host, check.dialogs);
  if (check.locked === true) return `${host} 的屏幕锁着，要主人先在那台电脑上解锁`;
  return undefined;
}

export interface DialogWatch {
  /** Settles with the dialogs that came up after `baseline`; never settles if none does. */
  found: Promise<ScreenDialog[]>;
  stop(): void;
}

/**
 * Looks at the screen while a command runs: a command waiting on a dialog that only a person
 * can answer would otherwise sit until its timeout. A failed look is skipped, not reported.
 */
export function watchForDialogs(
  look: () => Promise<ScreenCheck | undefined>,
  baseline: ScreenCheck,
  timing: { firstMs: number; everyMs: number } = { firstMs: 2_000, everyMs: 3_000 },
): DialogWatch {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const found = new Promise<ScreenDialog[]>((resolve) => {
    const tick = async (): Promise<void> => {
      const check = await look().catch(() => undefined);
      if (stopped) return;
      const fresh = check === undefined ? [] : newDialogs(baseline, check);
      if (fresh.length > 0) {
        resolve(fresh);
        return;
      }
      timer = setTimeout(() => void tick(), timing.everyMs);
    };
    timer = setTimeout(() => void tick(), timing.firstMs);
  });
  return {
    found,
    stop: () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}
