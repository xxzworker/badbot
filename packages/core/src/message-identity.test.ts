import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { ServerEvent } from "@pibot/protocol";
import { createPiBotSession } from "./bot-session.js";
import { registerFakeProvider } from "./fake-provider.js";
import { readHistory } from "./history.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("round-trips distinct client IDs and streaming IDs through the real offline transcript", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-identity-"));
  dirs.push(dataDir);
  registerFakeProvider();
  const session = await createPiBotSession({ botId: "main", dataDir, model: "fake/echo" });
  const events: ServerEvent[] = [];
  session.subscribe((event) => events.push(event));
  try {
    await session.prompt("重复的一句", { clientId: "client-a" });
    await session.prompt("重复的一句", { clientId: "client-b" });
    const history = readHistory({ botId: "main", dataDir });
    expect(history.messages.filter((message) => message.role === "user").map((message) => message.clientId)).toEqual(["client-a", "client-b"]);
    for (const event of events) {
      if (event.type !== "message.end" || event.message.role !== "assistant") continue;
      expect(history.messages.find((message) => message.liveId === event.messageId)?.text).toBe(event.message.text);
    }
  } finally {
    await session.dispose();
  }
});
