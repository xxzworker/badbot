import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatMessage, ServerEvent } from "@pibot/protocol";
import { createPiBotSession, type BotSession } from "../bot-session.js";
import { registerFakeProvider, setFakeProviderResponses } from "../fake-provider.js";
import { createAskBotRuntime } from "./runtime.js";

/**
 * Bot-to-bot round trip over two real pi sessions (fake provider, no network): a question
 * fenced into the other bot's chat, its final text routed back as an [ASK] follow-up.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function settle(ms = 50): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition never became true");
    await settle();
  }
}

function userTexts(events: ReadonlyArray<{ botId: string; event: ServerEvent }>, botId: string): string[] {
  return events
    .filter((item) => item.botId === botId)
    .map((item) => item.event)
    .filter((event) => event.type === "message.end" && event.message.role === "user")
    .map((event) => (event as { message: ChatMessage }).message.text);
}

describe("asks: two bots round trip", () => {
  it("delivers the question fenced and routes the answer back as an [ASK] follow-up", async () => {
    registerFakeProvider();
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-asks-round-trip-"));
    dirs.push(dataDir);
    const events: Array<{ botId: string; event: ServerEvent }> = [];
    const sessions: Record<string, BotSession> = {};
    const runtime = createAskBotRuntime({
      dataDir,
      listBots: () => [
        { id: "alice", name: "Alice" },
        { id: "bob", name: "Bob" },
      ],
      deliver: async (input) => {
        const target = sessions[input.botId];
        if (target === undefined) throw new Error(`no session for ${input.botId}`);
        await target.followUp(input.text, undefined, input.attachments);
      },
      notice: () => {
        // Acknowledgements are UI rows; this test only cares about the delivery.
      },
    });
    for (const botId of ["alice", "bob"]) {
      const session = await createPiBotSession({ botId, dataDir, model: "fake/echo" });
      sessions[botId] = session;
      session.subscribe((event) => {
        events.push({ botId, event });
        runtime.observe(botId, event);
      });
    }
    setFakeProviderResponses([
      fauxAssistantMessage("我是 Bob，明天十点开会"),
      fauxAssistantMessage("收到，谢谢 Bob"),
    ]);

    await runtime.ask("alice", "bob", "明天几点开会？");
    await waitFor(() => userTexts(events, "bob").length > 0);
    expect(userTexts(events, "bob")).toEqual(["[来自 Alice 的消息]\n明天几点开会？"]);

    await waitFor(() => userTexts(events, "alice").length > 0);
    expect(userTexts(events, "alice")).toEqual([
      "[ASK] Bob 回复了你的问题「明天几点开会？」：\n我是 Bob，明天十点开会",
    ]);
    expect(runtime.listOpen("alice")).toEqual([]);
  }, 30_000);
});
