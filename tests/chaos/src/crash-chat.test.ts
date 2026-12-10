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
 * Scenario 2 (black box): SIGKILL the server in the middle of a chat turn
 * (a bash tool call blocked by a BASH_ENV shim), restart on the same data dir.
 * History must survive with one copy of the user message, the interrupted tool
 * call must read "cancelled", and the bot must answer a new message afterwards.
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

describe("chaos: crash mid-chat", () => {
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

  it("keeps history intact, cancels the interrupted tool and still replies after restart", async () => {
    dataDir = await makeTempDataDir("chat");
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

    await waitFor("bash tool marker", () => {
      const lines = readLines(sideEffect);
      return lines.includes("bash-tool-ran") ? true : undefined;
    }, 20_000);
    const recordedPid = Number(readLines(pidFile)[0] ?? "");
    if (Number.isInteger(recordedPid) && recordedPid > 0) toolPid = recordedPid;

    // The tool is still blocked, so the bot must be mid-turn when we kill it.
    await waitFor(
      "bot running before crash",
      async () => {
        const result = await ws?.request({ type: "bots.list" });
        if (result?.type !== "bots.list") return undefined;
        const main: BotView | undefined = result.bots.find((bot) => bot.id === "main");
        return main?.state === "running" ? main : undefined;
      },
      15_000,
    );

    // History reads sweep any persisted "running" tool call to "cancelled"
    // (the JSONL has no live channel), so the pre-crash state is asserted via
    // bots.list above; the post-restart sweep is asserted below.
    await first.crash();

    const second = await startServer({ dataDir, env });
    handle = second;
    const ws2 = await ChaosWs.connect(second.baseUrl, token);
    ws = ws2;

    await waitFor(
      "cancelled bash tool after restart",
      async () => {
        const history = await chatHistory(ws2, "main");
        const bash = history.tools.find((tool) => tool.name === "bash");
        return bash?.status === "cancelled" ? history : undefined;
      },
      20_000,
    );

    const recovered = await chatHistory(ws2, "main");
    const users = recovered.messages.filter((message) => message.role === "user");
    expect(users.map((message) => message.text)).toEqual(["运行演示"]);
    expect(new Set(recovered.messages.map((message) => message.id)).size).toBe(recovered.messages.length);
    const assistantsBefore = recovered.messages.filter((message) => message.role === "assistant");
    expect(assistantsBefore).toHaveLength(1);
    expect(assistantsBefore[0]?.text).toContain("我来处理");

    const reply = ws2.waitForEvent(
      "message.end",
      (event) => event.message.role === "assistant" && event.message.text.includes("你说：你好"),
      30_000,
    );
    const secondSend = await ws2.request({ type: "chat.send", botId: "main", text: "你好" });
    expect(secondSend.type).toBe("ack");
    const replyEvent = await reply;
    expect(replyEvent.message.text).toContain("（离线演示）你说：你好");

    const after = await chatHistory(ws2, "main");
    const usersAfter = after.messages.filter((message) => message.role === "user");
    expect(usersAfter.map((message) => message.text)).toEqual(["运行演示", "你好"]);
    const assistants = after.messages.filter((message) => message.role === "assistant");
    expect(assistants).toHaveLength(2);
    expect(assistants.filter((message) => message.text.includes("你说：你好"))).toHaveLength(1);
    expect(new Set(after.messages.map((message) => message.id)).size).toBe(after.messages.length);
  }, 60_000);
});
