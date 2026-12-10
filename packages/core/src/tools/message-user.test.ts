import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerEvent } from "@pibot/protocol";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vitest";
import { createPiBotSession } from "../bot-session.js";
import { registerFakeProvider, setFakeProviderResponses } from "../fake-provider.js";
import {
  createMessageUserTool,
  MESSAGE_USER_BUBBLE_PREFIX,
  MESSAGE_USER_MAX_CHARS,
  MESSAGE_USER_TOOL_NAME,
} from "./message-user.js";

const tool = createMessageUserTool();
type ExecuteContext = Parameters<typeof tool.execute>[4];
const context = undefined as unknown as ExecuteContext;
const dataDirs: string[] = [];

afterEach(() => {
  for (const dataDir of dataDirs.splice(0)) rmSync(dataDir, { recursive: true, force: true });
});

describe("message_user tool", () => {
  it("returns an immediate success result for trimmed text", async () => {
    const result = await tool.execute("c1", { text: "  进度更新  " }, undefined, undefined, context);
    expect(result.content).toEqual([{ type: "text", text: "已发送" }]);
  });

  it("rejects empty and overlong messages", async () => {
    await expect(tool.execute("c1", { text: "   " }, undefined, undefined, context)).rejects.toThrow(
      "内容不能为空",
    );
    await expect(
      tool.execute("c1", { text: "x".repeat(MESSAGE_USER_MAX_CHARS + 1) }, undefined, undefined, context),
    ).rejects.toThrow("太长了，请拆成几条分开发。");
  });

  it("tells the model where the bubble lands and how to split it", () => {
    const description = tool.description ?? "";
    // A room turn reaches the owner in private, and an answer is not torn into pieces.
    expect(description).toContain("只到私聊");
    expect(description).toContain("几件事分开说，同一件事别切碎");
    expect(description).toContain("不要用它代替最后的正常回复");
    // The catalog line is the first sentence; keep it as short as before.
    expect(description.split(/[。.\n]/)[0]?.length).toBeLessThanOrEqual(30);
  });

  it("shows a progress bubble before the result of a long task (fake provider)", async () => {
    registerFakeProvider();
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-message-user-"));
    dataDirs.push(dataDir);
    setFakeProviderResponses([
      fauxAssistantMessage(fauxToolCall(MESSAGE_USER_TOOL_NAME, { text: "我先查一下昨天的日志" })),
      fauxAssistantMessage("查完了：没有报错"),
    ]);
    const session = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      tools: [createMessageUserTool()],
    });
    const ends: ServerEvent[] = [];
    session.subscribe((event) => {
      if (event.type === "message.end" && event.message.role === "assistant") ends.push(event);
    });
    await session.prompt("看一下昨天的日志，有错就修");
    await session.dispose();

    const bubbles = ends.flatMap((event) =>
      event.type === "message.end" && event.message.id.startsWith(MESSAGE_USER_BUBBLE_PREFIX) ? [event.message] : [],
    );
    expect(bubbles.map((message) => message.text)).toEqual(["我先查一下昨天的日志"]);
    const last = ends.at(-1);
    expect(last?.type).toBe("message.end");
    if (last?.type !== "message.end") throw new Error("no final message");
    expect(last.message.text).toBe("查完了：没有报错");
    expect(last.message.id.startsWith(MESSAGE_USER_BUBBLE_PREFIX)).toBe(false);
  });
});
