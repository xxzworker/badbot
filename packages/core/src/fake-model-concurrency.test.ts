import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerEvent } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { createPiBotSession } from "./bot-session.js";
import { registerFakeProvider } from "./fake-provider.js";

const dataDirs: string[] = [];

afterEach(() => {
  for (const dataDir of dataDirs.splice(0)) rmSync(dataDir, { recursive: true, force: true });
});

/** Its own file: other offline tests replace the shared response queue with scripted steps. */
describe("offline fake model under concurrent calls", () => {
  it("answers bots that ask at the same moment, like the members of a group", async () => {
    registerFakeProvider();
    const sessions = await Promise.all(
      ["main", "helper", "third"].map(async (botId) => {
        const dataDir = mkdtempSync(join(tmpdir(), `pibot-fake-concurrent-${botId}-`));
        dataDirs.push(dataDir);
        const session = await createPiBotSession({ botId, dataDir, model: "fake/echo" });
        const events: ServerEvent[] = [];
        session.subscribe((event) => events.push(event));
        return { session, events };
      }),
    );

    // Started in the same tick: each request takes its step before any of them runs.
    await Promise.all(sessions.map(({ session }) => session.prompt("你好")));
    await Promise.all(sessions.map(({ session }) => session.dispose()));

    for (const { events } of sessions) {
      const replies = events.flatMap((event) =>
        event.type === "message.end" && event.message.role === "assistant" ? [event.message.text] : [],
      );
      expect(replies.some((text) => text.includes("离线演示"))).toBe(true);
      expect(events.some((event) => event.type === "message.end" && event.message.role === "system")).toBe(false);
    }
  }, 20_000);
});
