import { describe, expect, it } from "vitest";
import type { TaskGrantAction } from "../exec/task-grant.js";
import { FIXTURE_PNG } from "../tools/image.js";
import { coordinateSpace, createDesktopTool } from "./desktop.js";
import type { SshHostInfo } from "./tool.js";

const HOSTS: SshHostInfo[] = [{ id: "box", name: "工作站", host: "10.0.0.3", port: 22, user: "dev", dir: "~" }];
const LINUX_PROBE = "os:Linux\nhas:xdotool\nhas:import\nsize:2560 1440\n";
const MAC_PROBE = "os:Darwin\nhas:cliclick\nsize:1512 982\n";

/** The script inside `exec sh -c '<script>' '<mark>'`, as the tool wrote it. */
function unwrap(command: string): string {
  const match = /^exec sh -c '([\s\S]*)' 'pibot-desktop-[0-9a-f-]+'$/.exec(command);
  return match?.[1] === undefined ? command : match[1].replaceAll("'\\''", "'");
}

/** `state.probe` and `state.after` can change between calls, like the real screen. */
function makeTool(probe: string, screen = "2560 1440", exitCode = 0) {
  const commands: string[] = [];
  const approvals: TaskGrantAction[] = [];
  const timeouts: number[] = [];
  const screens: Array<{ host: string; mimeType: string }> = [];
  const state = { probe, after: "", exitCode };
  const tool = createDesktopTool({
    botId: "bot",
    listHosts: () => HOSTS,
    exec: async (_id, command, options) => {
      commands.push(unwrap(command));
      if (options.timeout !== undefined) timeouts.push(options.timeout);
      if (command.includes("uname -s")) return { stdout: Buffer.from(state.probe), stderr: Buffer.alloc(0), exitCode: 0 };
      if (state.exitCode !== 0) return { stdout: Buffer.alloc(0), stderr: Buffer.from("Can't open display"), exitCode: state.exitCode };
      return {
        stdout: Buffer.concat([Buffer.from(`${screen}\n${state.after}--pibot-png--\n`), FIXTURE_PNG]),
        stderr: Buffer.alloc(0),
        exitCode: 0,
      };
    },
    grant: {
      ensure: async (action) => {
        approvals.push(action);
      },
    },
    onScreen: (image, host) => void screens.push({ host: `${host.id} ${host.name}`, mimeType: image.mimeType }),
  });
  const run = (params: Record<string, unknown>) =>
    tool.execute("c1", { host: "box", ...params } as never, undefined, undefined, {} as never);
  const textOf = async (params: Record<string, unknown>): Promise<string> =>
    ((await run(params)).content[0] as { text: string }).text;
  return { run, textOf, commands, approvals, timeouts, screens, state };
}

describe("desktop tool", () => {
  it("scales the screen so the long side fits 1280", () => {
    expect(coordinateSpace(2560, 1440)).toEqual({ width: 1280, height: 720 });
    expect(coordinateSpace(1024, 768)).toEqual({ width: 1024, height: 768 });
  });

  it("maps a click back to real pixels and returns one screenshot", async () => {
    const { run, commands, approvals, screens } = makeTool(LINUX_PROBE);
    const result = await run({ action: "click", x: 640, y: 360, target: "保存按钮：保存草稿" });
    // The owner gets the same picture, with the computer it shows.
    expect(screens).toEqual([{ host: "box 工作站", mimeType: "image/png" }]);
    expect(commands).toHaveLength(2);
    expect(commands[1]).toContain("xdotool mousemove 1280 720 click --repeat 1 1");
    expect(commands[1]).toContain("import -window root png:-");
    expect(approvals[0]).toEqual({
      place: "工作站",
      detail: "保存按钮：保存草稿\nxdotool mousemove 1280 720 click --repeat 1 1",
      subject: "保存按钮：保存草稿",
    });
    expect(result.content[0]).toMatchObject({ type: "text" });
    expect((result.content[0] as { text: string }).text).toContain("1280×720");
    expect(result.content[1]).toMatchObject({ type: "image", mimeType: "image/png" });
    await run({ action: "screenshot" });
    expect(commands.filter((command) => command.includes("uname -s"))).toHaveLength(1);
  });

  it("marks a quit or close chord as irreversible, so it asks every time", async () => {
    const { run, approvals } = makeTool(MAC_PROBE, "1512 982");
    await run({ action: "key", keys: "cmd+q" });
    await run({ action: "key", keys: "cmd+a" });
    expect(approvals[0]?.irreversible).toBe("关窗口、退出或删除：cmd+q");
    expect(approvals[1]?.irreversible).toBeUndefined();
  });

  it("asks every time for a Return right after typed text, which in a chat box sends it", async () => {
    const { run, approvals } = makeTool(LINUX_PROBE);
    // A Return with nothing typed (a dialog's default button) rides on the grant.
    await run({ action: "key", keys: "Return" });
    await run({ action: "type", text: "今晚的会取消了" });
    await run({ action: "screenshot" });
    await run({ action: "key", keys: "Return" });
    // shift+Return is a new line; ctrl+Return sends in many chat apps.
    await run({ action: "type", text: "第二行" });
    await run({ action: "key", keys: "shift+Return" });
    await run({ action: "key", keys: "ctrl+Enter" });
    // A click moves the focus: the Return after it is a form's or a dialog's.
    await run({ action: "type", text: "pibot" });
    await run({ action: "click", x: 10, y: 10, target: "搜索按钮旁的空白" });
    await run({ action: "key", keys: "Return" });
    // Text carrying its own line break presses Return as it types.
    await run({ action: "type", text: "好的\n" });
    expect(approvals.map((action) => action.irreversible)).toEqual([
      undefined,
      undefined,
      undefined,
      "输入文字后回车，可能发出：「今晚的会取消了」",
      undefined,
      undefined,
      "输入文字后回车，可能发出：「第二行」",
      undefined,
      undefined,
      undefined,
      "文字里带回车，可能发出：「好的」",
    ]);
  });

  it("rejects a click or drag without a target before touching the host", async () => {
    const { run, commands } = makeTool(LINUX_PROBE);
    await expect(run({ action: "click", x: 1, y: 1 })).rejects.toThrow("target");
    await expect(run({ action: "drag", x: 1, y: 1, x2: 5, y2: 5, target: " " })).rejects.toThrow("target");
    expect(commands).toHaveLength(0);
  });

  it("runs follow-up steps in the same call and rejects clicks among them", async () => {
    const { run, commands } = makeTool(LINUX_PROBE);
    await run({ action: "key", keys: "ctrl+Enter", then: [{ action: "wait", ms: 500 }, { action: "scroll", direction: "down", amount: 2 }] });
    expect(commands[1]).toContain("xdotool key -- 'ctrl+Return'\nsleep 0.500\nxdotool click --repeat 2 5");
    await expect(run({ action: "screenshot", then: [{ action: "click", x: 1, y: 1 }] })).rejects.toThrow("action 只能是");
    await expect(run({ action: "move", x: 2000, y: 10 })).rejects.toThrow("超出截图范围");
  });

  it("drives macOS with cliclick in points", async () => {
    const { run, commands } = makeTool(MAC_PROBE, "1512 982");
    await run({ action: "click", x: 100, y: 50, count: 2, target: "图标：打开文件夹" });
    expect(commands[1]).toContain("cliclick dc:118,59");
    expect(commands[1]).toContain("screencapture -x");
    await run({ action: "key", keys: "cmd+a" });
    expect(commands[2]).toContain("cliclick kd:cmd 't:a' ku:cmd");
    await run({ action: "type", text: "it's" });
    expect(commands[3]).toContain("cliclick -w 20 't:it'\\''s'");
    await run({ action: "scroll", direction: "down", amount: 3 });
    expect(commands[4]).toContain("CGEventCreateScrollWheelEvent($(),1,2,-3,0)");
    await expect(run({ action: "click", x: 1, y: 1, button: "middle", target: "链接：新标签打开" })).rejects.toThrow("中键");
  });

  it("explains what to install", async () => {
    await expect(makeTool("os:Darwin\nsize:1512 982\n").run({ action: "screenshot" })).rejects.toThrow("brew install cliclick");
    await expect(makeTool("os:Linux\nhas:scrot\n").run({ action: "screenshot" })).rejects.toThrow("apt install xdotool");
    await expect(makeTool("os:Linux\nhas:xdotool\nhas:scrot\nsize:Error: Can't open display\n").run({ action: "screenshot" }))
      .rejects.toThrow("DISPLAY");
  });

  it("holds modifiers around a click, a drag and a scroll", async () => {
    const { run, commands } = makeTool(LINUX_PROBE);
    await run({ action: "click", x: 100, y: 50, modifiers: "shift", target: "第 3 行：连选到这一行" });
    expect(commands[1]).toContain("xdotool keydown shift\nxdotool mousemove 200 100 click --repeat 1 1\nxdotool keyup shift");
    await run({ action: "scroll", direction: "down", amount: 2, modifiers: "ctrl+shift" });
    expect(commands[2]).toContain("xdotool keydown ctrl\nxdotool keydown shift\nxdotool click --repeat 2 5\nxdotool keyup ctrl\nxdotool keyup shift");
    await run({ action: "drag", x: 10, y: 10, x2: 20, y2: 20, modifiers: "ctrl", target: "滑块：拖到最大" });
    expect(commands[3]).toContain("xdotool keydown ctrl\nxdotool mousemove 20 20 mousedown 1");
    expect(commands[3]).toContain("mouseup 1\nxdotool keyup ctrl");
  });

  it("holds modifiers with cliclick and scroll flags on macOS", async () => {
    const { run, commands } = makeTool(MAC_PROBE, "1512 982");
    await run({ action: "click", x: 100, y: 50, modifiers: "cmd", target: "第 2 项：多选" });
    expect(commands[1]).toContain("cliclick kd:cmd c:118,59 ku:cmd");
    await run({ action: "scroll", direction: "right", amount: 2, modifiers: "shift" });
    expect(commands[2]).toContain("CGEventCreateScrollWheelEvent($(),1,2,0,-2)");
    expect(commands[2]).toContain("CGEventSetFlags(e,131072)");
    await expect(run({ action: "scroll", direction: "down", modifiers: "fn" })).rejects.toThrow("不支持 fn");
  });

  it("rejects modifiers where they cannot apply and unknown names", async () => {
    const { run, commands } = makeTool(LINUX_PROBE);
    await expect(run({ action: "type", text: "a", modifiers: "shift" })).rejects.toThrow("modifiers 只能用于");
    await expect(run({ action: "click", x: 1, y: 1, modifiers: "hyper", target: "按钮：确定" })).rejects.toThrow("不认识的修饰键");
    expect(commands.filter((command) => !command.includes("uname -s"))).toHaveLength(0);
  });

  it("allows a long press for hold-to-prove widgets and counts it in the timeout", async () => {
    const { run, commands, timeouts } = makeTool(LINUX_PROBE);
    await run({ action: "click", x: 10, y: 10, holdMs: 30_000, target: "「按住证明我是人」控件：按住不放" });
    expect(commands[1]).toContain("mousedown 1 sleep 30.000 mouseup 1");
    expect(timeouts.at(-1)).toBe(90);
    await expect(run({ action: "click", x: 1, y: 1, holdMs: 30_001, target: "按钮：确定" })).rejects.toThrow("holdMs 要在 0 到 30000 之间");
    await expect(run({ action: "click", x: 1, y: 1, holdMs: 500, count: 2, target: "按钮：确定" })).rejects.toThrow("不能和 count、modifiers 一起用");
    await expect(run({ action: "click", x: 1, y: 1, holdMs: 500, modifiers: "shift", target: "按钮：确定" })).rejects.toThrow("不能和 count、modifiers 一起用");
  });

  it("tells a missing tool from a missing screen-recording grant, and names each", async () => {
    const both = makeTool("os:Darwin\nsize:1512 982\nscreen:0\ninput:0\n").run({ action: "screenshot" });
    await expect(both).rejects.toThrow(/brew install cliclick[\s\S]*录屏与系统录音[\s\S]*辅助功能/);
    const grant = makeTool("os:Darwin\nhas:cliclick\nsize:1512 982\nscreen:0\ninput:1\n").run({ action: "screenshot" });
    await expect(grant).rejects.toThrow("没有「录屏」权限");
    await expect(makeTool("os:Darwin\nhas:cliclick\nsize:1512 982\nscreen:0\n").run({ action: "screenshot" }))
      .rejects.not.toThrow("cliclick");
  });

  it("looks without the accessibility grant but refuses input until it is given", async () => {
    const { run, textOf, commands, state } = makeTool(`${MAC_PROBE}screen:1\ninput:0\n`, "1512 982");
    expect(await textOf({ action: "screenshot" })).toContain("当前屏幕");
    await expect(run({ action: "click", x: 1, y: 1, target: "按钮：确定" })).rejects.toThrow("没有「辅助功能」权限");
    expect(commands.filter((command) => command.includes("cliclick c:"))).toHaveLength(0);
    state.probe = `${MAC_PROBE}screen:1\ninput:1\n`;
    await run({ action: "click", x: 1, y: 1, target: "按钮：确定" });
    expect(commands.at(-1)).toContain("cliclick c:");
  });

  it("reports a system dialog a step brought up and sends no input while it is up", async () => {
    const { run, textOf, commands, state } = makeTool(MAC_PROBE, "1512 982");
    state.after = "screen:1\ninput:1\nlocked:0\ndialog:77 UserNotificationCenter\n";
    const note = await textOf({ action: "key", keys: "Return" });
    expect(note).toContain("弹出了系统提示框");
    expect(note).toContain("现在就停下");
    state.probe = `${MAC_PROBE}dialog:77 UserNotificationCenter\n`;
    const before = commands.length;
    await expect(run({ action: "click", x: 1, y: 1, target: "允许按钮：放行" })).rejects.toThrow("只能由主人在那台电脑上处理");
    expect(commands.slice(before).every((command) => command.includes("uname -s"))).toBe(true);
    state.after = "";
    expect(await textOf({ action: "screenshot" })).not.toContain("弹出");
    state.probe = MAC_PROBE;
    await run({ action: "click", x: 1, y: 1, target: "按钮：确定" });
    expect(commands.at(-1)).toContain("cliclick c:");
  });

  it("types nothing into a locked screen", async () => {
    const { run, textOf } = makeTool(`${MAC_PROBE}locked:1\n`, "1512 982");
    expect(await textOf({ action: "screenshot" })).toContain("当前屏幕");
    await expect(run({ action: "type", text: "hello" })).rejects.toThrow("屏幕锁着");
  });

  it("names the grant when a screenshot fails because it was taken away", async () => {
    const { run, state } = makeTool(`${MAC_PROBE}screen:1\n`, "1512 982");
    await run({ action: "screenshot" });
    state.exitCode = 1;
    state.probe = `${MAC_PROBE}screen:0\n`;
    await expect(run({ action: "screenshot" })).rejects.toThrow("没有「录屏」权限");
  });

  it("reports a failed action with the remote error", async () => {
    await expect(makeTool(LINUX_PROBE, "2560 1440", 1).run({ action: "screenshot" })).rejects.toThrow("Can't open display");
  });
});

describe("desktop tool honors the abort signal", () => {
  it("hands the signal to every ssh call and ends when the turn is stopped", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const tool = createDesktopTool({
      botId: "bot",
      listHosts: () => HOSTS,
      exec: (_id, _command, options) => {
        const signal = options.signal;
        signals.push(signal);
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("This operation was aborted")), { once: true });
        });
      },
    });
    const controller = new AbortController();
    const waiting = tool.execute("c1", { host: "box", action: "screenshot" }, controller.signal, undefined, {} as never);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(signals[0]).toBe(controller.signal);
    const started = Date.now();
    controller.abort();
    await expect(waiting).rejects.toThrow(/abort/i);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("kills the remote script when the owner stops mid-step", async () => {
    const commands: string[] = [];
    const tool = createDesktopTool({
      botId: "bot",
      listHosts: () => HOSTS,
      exec: (_id, command, options) => {
        commands.push(command);
        if (command.includes("uname -s")) return Promise.resolve({ stdout: Buffer.from(LINUX_PROBE), stderr: Buffer.alloc(0), exitCode: 0 });
        if (command.startsWith("pkill")) return Promise.resolve({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 });
        return new Promise((_resolve, reject) => {
          options.signal?.addEventListener("abort", () => reject(new Error("This operation was aborted")), { once: true });
        });
      },
    });
    const controller = new AbortController();
    const waiting = tool.execute("c1", { host: "box", action: "wait", ms: 20000, then: [{ action: "move", x: 5, y: 5 }] }, controller.signal, undefined, {} as never);
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await expect(waiting).rejects.toThrow(/abort/i);
    const mark = /exec sh -c [\s\S]* '(pibot-desktop-[0-9a-f-]+)'$/.exec(commands[1] ?? "")?.[1];
    expect(mark).toBeDefined();
    expect(commands[2]).toBe(`pkill -f '[p]${(mark ?? "").slice(1)}' || true`);
  });

  it("touches nothing when the turn is already stopped", async () => {
    let execs = 0;
    const tool = createDesktopTool({
      botId: "bot",
      listHosts: () => HOSTS,
      exec: async () => {
        execs += 1;
        return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
      },
    });
    const controller = new AbortController();
    controller.abort();
    await expect(
      tool.execute("c1", { host: "box", action: "screenshot" }, controller.signal, undefined, {} as never),
    ).rejects.toThrow(/abort/i);
    expect(execs).toBe(0);
  });
});
