import { describe, expect, it } from "vitest";
import {
  SCREEN_CHECK_SCRIPT,
  describeBlocker,
  mergeScreenCheck,
  newDialogs,
  parseScreenCheck,
} from "./screen-check.js";

describe("screen check", () => {
  it("reads the two macOS grants, the lock and the dialogs a person must answer", () => {
    const check = parseScreenCheck(
      "os:Darwin\nhas:cliclick\nscreen:0\ninput:1\nlocked:0\ndialog:60797 universalAccessAuthWarn\ndialog:12 Finder\n",
    );
    expect(check).toEqual({
      os: "Darwin",
      screen: false,
      input: true,
      locked: false,
      dialogs: [{ id: "60797", label: "辅助功能授权请求" }],
    });
  });

  it("knows the X11 password and polkit prompts by their window class", () => {
    const check = parseScreenCheck("os:Linux\ndialog:0x3a00004 polkit-gnome-authentication-agent-1,Polkit-gnome-authentication-agent-1\ndialog:0x1 xterm,XTerm\n");
    expect(check.dialogs).toEqual([{ id: "0x3a00004", label: "系统授权（polkit）对话框" }]);
    expect(check.screen).toBeUndefined();
  });

  it("tells a dialog that just came up from one that was already there", () => {
    const before = parseScreenCheck("dialog:1 SecurityAgent\n");
    const after = parseScreenCheck("dialog:1 SecurityAgent\ndialog:2 UserNotificationCenter\n");
    expect(newDialogs(before, after).map((dialog) => dialog.id)).toEqual(["2"]);
  });

  it("keeps what a later look did not say", () => {
    const merged = mergeScreenCheck(parseScreenCheck("os:Darwin\nscreen:1\ninput:0\n"), parseScreenCheck("locked:1\n"));
    expect(merged).toEqual({ os: "Darwin", screen: true, input: false, locked: true, dialogs: [] });
  });

  it("says who has to act, a dialog before a lock", () => {
    expect(describeBlocker("mac", parseScreenCheck("locked:1\ndialog:3 coreautha\n"))).toContain("触控 ID 或密码验证");
    expect(describeBlocker("mac", parseScreenCheck("locked:1\n"))).toContain("解锁");
    expect(describeBlocker("mac", parseScreenCheck("locked:0\n"))).toBeUndefined();
  });

  it("keeps the JXA inside one single-quoted shell word", () => {
    const js = /osascript -l JavaScript -e '([^']*)'/.exec(SCREEN_CHECK_SCRIPT)?.[1];
    expect(js).toContain("CGPreflightScreenCaptureAccess");
    expect(js).toContain("AXIsProcessTrusted");
  });
});
