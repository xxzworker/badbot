import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BotConfigView, RoomConfigView, RoomView } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  apiJson,
  bootstrapAuth,
  ChaosWs,
  killProcessGroup,
  makeTempDataDir,
  readLines,
  removeDir,
  startServer,
  waitFor,
  type ServerHandle,
} from "./harness.js";

/**
 * Scenario: SIGKILL the server in the middle of a room turn (a bash tool call
 * blocked by a BASH_ENV shim), restart on the same data dir without the hang.
 * The queue must come back, the interrupted speakers must not double-post, and
 * a later owner message still gets a reply.
 *
 * Every new line wakes every member (625fb33). The owner @-s main, so helper
 * stays silent as the room rules ask (the offline model follows them) and only
 * main runs the demo's bash step and is cut off by the crash. After the restart
 * main finishes; helper, not @-ed by main's reply either, stays silent again,
 * and the room goes idle.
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

const ROOM_ID = "chaos-room-crash";

describe("chaos: crash mid-room-turn", () => {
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

  it("restores the room queue after a crash and does not repeat the interrupted speech", async () => {
    dataDir = await makeTempDataDir("room-crash");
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

    const helper = await apiJson<BotConfigView>(first.baseUrl, token, "/api/v1/bots", {
      method: "POST",
      body: JSON.stringify({ id: "helper", name: "助手", model: "fake/echo" }),
    });
    expect(helper.id).toBe("helper");

    const room = await apiJson<RoomConfigView>(first.baseUrl, token, "/api/v1/rooms", {
      method: "POST",
      body: JSON.stringify({
        id: ROOM_ID,
        name: "崩溃群",
        memberIds: ["main", "helper"],
        adminId: "main",
      }),
    });
    expect(room.memberIds).toEqual(["main", "helper"]);

    ws = await ChaosWs.connect(first.baseUrl, token);
    // room.send awaits drain, so a hung bash would block the ack. Fire it and
    // watch events / the side-effect file instead of waiting for the response.
    void ws.request({ type: "room.send", roomId: ROOM_ID, text: "@main 运行演示" }).catch(() => undefined);

    await waitFor("bash tool marker", () => {
      const lines = readLines(sideEffect);
      return lines.includes("bash-tool-ran") ? true : undefined;
    }, 20_000);
    const recordedPid = Number(readLines(pidFile)[0] ?? "");
    if (Number.isInteger(recordedPid) && recordedPid > 0) toolPid = recordedPid;

    await waitFor(
      "main speaking in the room before crash",
      () => {
        for (const event of ws?.received ?? []) {
          if (event.type === "room.update" && event.room.id === ROOM_ID && event.room.speakingBotIds.includes("main")) {
            return event.room;
          }
        }
        return undefined;
      },
      15_000,
    );

    await first.crash();

    const second = await startServer({ dataDir });
    handle = second;
    const ws2 = await ChaosWs.connect(second.baseUrl, token);
    ws = ws2;

    const settled = await waitFor(
      "room idle after main finished its restored turn",
      async () => {
        const list = await ws2.request({ type: "rooms.list" });
        if (list.type !== "rooms.list") return undefined;
        const view = list.rooms.find((item) => item.id === ROOM_ID);
        if (view === undefined || view.speakingBotIds.length > 0 || view.queue.length > 0) return undefined;
        const history = await ws2.request({ type: "room.history", roomId: ROOM_ID });
        if (history.type !== "room.history") return undefined;
        const answered = history.messages.some(
          (message) => message.role === "assistant" && message.botId === "main" && message.text.includes("命令已经执行"),
        );
        return answered ? history : undefined;
      },
      40_000,
    );

    const users = settled.messages.filter((message) => message.role === "user");
    expect(users.map((message) => message.text)).toEqual(["@main 运行演示"]);
    // A restored turn that failed would show here (the offline model once failed two members at once).
    expect(settled.messages.filter((message) => message.role === "system" && message.text.startsWith("出错了"))).toEqual([]);
    // The crash hit main inside its bash step, so the restart asks it again (qf-rooms item 3);
    // what must not happen is main saying that answer twice.
    const bashAnswers = (botId: string) =>
      settled.messages.filter(
        (message) => message.role === "assistant" && message.botId === botId && message.text.includes("命令已经执行"),
      );
    expect(bashAnswers("main")).toHaveLength(1);
    expect(bashAnswers("helper").length).toBeLessThanOrEqual(1);
    expect(new Set(settled.messages.map((message) => message.id)).size).toBe(settled.messages.length);

    // A later line to the other member is still answered after the restart.
    const startIndex = ws2.received.length;
    const secondSend = await ws2.request({ type: "room.send", roomId: ROOM_ID, text: "@helper 你好" });
    expect(secondSend.type).toBe("ack");
    await waitFor(
      "helper answering after the restart",
      () => {
        for (let index = startIndex; index < ws2.received.length; index += 1) {
          const event = ws2.received[index];
          if (
            event?.type === "message.end" &&
            event.message.role === "assistant" &&
            event.message.botId === "helper" &&
            event.message.roomId === ROOM_ID &&
            event.message.text.trim() !== ""
          ) {
            return event;
          }
        }
        return undefined;
      },
      30_000,
    );

    const after = await ws2.request({ type: "room.history", roomId: ROOM_ID });
    if (after.type !== "room.history") throw new Error(`unexpected result: ${after.type}`);
    const usersAfter = after.messages.filter((message) => message.role === "user");
    expect(usersAfter.map((message) => message.text)).toEqual(["@main 运行演示", "@helper 你好"]);
    expect(new Set(after.messages.map((message) => message.id)).size).toBe(after.messages.length);
  }, 90_000);
});
