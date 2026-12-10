import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BotView } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  bootstrapAuth,
  ChaosWs,
  chatHistory,
  killProcessGroup,
  makeTempDataDir,
  readLines,
  removeDir,
  startServer,
  waitFor,
  type ServerHandle,
} from "./harness.js";

/**
 * Scenario 3 (black box): SIGKILL the server while a turn is blocked in a tool
 * AND a second message is queued behind it. After the restart the queued
 * message must be answered exactly once, the interrupted turn must be reported
 * exactly once, and nothing may be duplicated in the transcript.
 */

const BASH_ENV_SCRIPT = [
  "echo() {",
  '  printf \'bash-tool-ran\\n\' >> "$PIBOT_CHAOS_SIDE_EFFECT"',
  '  printf \'%s\\n\' "$$" > "$PIBOT_CHAOS_TOOL_PID"',
  "  /bin/sleep 120",
  '  builtin echo "$@"',
  "}",
  "",
].join("\n");

const INTERRUPTED_NOTICE = "上一轮回复因服务重启被中断。";

describe("chaos: crash with a queued message", () => {
  let handle: ServerHandle | undefined;
  let ws: ChaosWs | undefined;
  let dataDir: string | undefined;
  let toolPid: number | undefined;

  afterEach(async () => {
    ws?.close();
    ws = undefined;
    await handle?.stop();
    handle = undefined;
    if (toolPid !== undefined) {
      killProcessGroup(toolPid);
      toolPid = undefined;
    }
    if (dataDir !== undefined) {
      await removeDir(dataDir);
      dataDir = undefined;
    }
  });

  it("answers the queued message once and shows one restart notice", async () => {
    dataDir = await makeTempDataDir("inbox");
    const sideEffect = join(dataDir, "bash-tool.log");
    const pidFile = join(dataDir, "bash.pid");
    const bashEnv = join(dataDir, "bash-env.sh");
    writeFileSync(bashEnv, BASH_ENV_SCRIPT);

    const env = {
      BASH_ENV: bashEnv,
      PIBOT_CHAOS_SIDE_EFFECT: sideEffect,
      PIBOT_CHAOS_TOOL_PID: pidFile,
    };

    const first = await startServer({ dataDir, env });
    handle = first;
    const { token } = await bootstrapAuth(first.baseUrl);
    ws = await ChaosWs.connect(first.baseUrl, token);

    const sent = await ws.request({ type: "chat.send", botId: "main", text: "运行演示" });
    expect(sent.type).toBe("ack");

    await waitFor(
      "bash tool marker",
      () => (readLines(sideEffect).includes("bash-tool-ran") ? true : undefined),
      20_000,
    );
    const recordedPid = Number(readLines(pidFile)[0] ?? "");
    if (Number.isInteger(recordedPid) && recordedPid > 0) toolPid = recordedPid;

    await waitFor(
      "bot running before the queued message",
      async () => {
        const result = await ws?.request({ type: "bots.list" });
        if (result?.type !== "bots.list") return undefined;
        const main: BotView | undefined = result.bots.find((bot) => bot.id === "main");
        return main?.state === "running" ? main : undefined;
      },
      15_000,
    );

    // Second message while busy: it is queued in the durable inbox and only
    // exists as a "queued" bubble in the UI.
    const queuedBubble = ws.waitForEvent(
      "message.start",
      (event) => event.message.delivery === "queued" && event.message.text === "排队问题",
      15_000,
    );
    const secondSend = await ws.request({ type: "chat.send", botId: "main", text: "排队问题" });
    expect(secondSend.type).toBe("ack");
    await queuedBubble;

    await first.crash();

    const second = await startServer({ dataDir, env });
    handle = second;
    const ws2 = await ChaosWs.connect(second.baseUrl, token);
    ws = ws2;

    // Recovery replays the queued message through the normal path.
    const reply = await waitFor(
      "replayed message answered",
      async () => {
        const history = await chatHistory(ws2, "main");
        const answered = history.messages.find(
          (message) => message.role === "assistant" && message.text.includes("你说：排队问题"),
        );
        return answered === undefined ? undefined : history;
      },
      30_000,
    );

    const users = reply.messages.filter((message) => message.role === "user");
    expect(users.map((message) => message.text)).toEqual(["运行演示", "排队问题"]);

    const notices = reply.messages.filter(
      (message) => message.role === "system" && message.text === INTERRUPTED_NOTICE,
    );
    expect(notices).toHaveLength(1);

    const answers = reply.messages.filter(
      (message) => message.role === "assistant" && message.text.includes("你说：排队问题"),
    );
    expect(answers).toHaveLength(1);

    // The interrupted tool call still reads "cancelled" after the restart.
    const bash = reply.tools.find((tool) => tool.name === "bash");
    expect(bash?.status).toBe("cancelled");

    expect(new Set(reply.messages.map((message) => message.id)).size).toBe(reply.messages.length);
  }, 90_000);
});
