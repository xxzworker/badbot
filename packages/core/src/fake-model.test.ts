import { memoryCardsRepo } from "./store/test-helpers.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentSystemPrompt, getSystemMessageText, type JsonObject, type TranscriptContext } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Attachment, ChatMessage } from "@pibot/protocol";
import { createPiBotSession } from "./bot-session.js";
import { registerFakeProvider, setFakeProviderResponses } from "./fake-provider.js";
import { readHistory } from "./history.js";
import { MODEL_FIRST_EVENT_MS } from "./model-stall.js";
import { MAX_STEPS_PER_RUN, STEP_LIMIT_NOTE } from "./session-runtime.js";
import { createGenerateImageTool } from "./tools/image.js";
import { createMessageUserTool } from "./tools/message-user.js";
import { textToolResult } from "./tools/result.js";
import { createAskUserGate, createAskUserTool } from "./tools/ask-user.js";

const dataDirs: string[] = [];

afterEach(() => {
  for (const dataDir of dataDirs.splice(0)) rmSync(dataDir, { recursive: true, force: true });
});

describe("offline fake model", () => {
  it("streams deterministic text and records non-zero usage", async () => {
    registerFakeProvider();
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-fake-model-"));
    dataDirs.push(dataDir);
    const usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }[] = [];
    const events: string[] = [];
    const session = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      onUsage: (record) => usage.push(record),
    });
    session.subscribe((event) => events.push(event.type));
    await session.prompt("你好");
    await session.dispose();

    expect(events).toContain("message.start");
    expect(events).toContain("message.delta");
    expect(events).toContain("message.end");
    expect(usage).toHaveLength(1);
    // The faux provider bills prompt tokens as input or simulated cache traffic.
    const prompt = usage[0];
    expect((prompt?.inputTokens ?? 0) + (prompt?.cacheReadTokens ?? 0) + (prompt?.cacheWriteTokens ?? 0)).toBeGreaterThan(0);
    expect(usage[0]?.outputTokens).toBeGreaterThan(0);
  });

  it("emits a separate bubble for the offline 汇报 tool", async () => {
    registerFakeProvider();
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-fake-message-user-"));
    dataDirs.push(dataDir);
    const session = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      tools: [createMessageUserTool()],
    });
    const events: import("@pibot/protocol").ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    await session.prompt("汇报一下");
    await session.dispose();

    expect(events.some((event) => event.type === "message.end" && event.message.id.startsWith("say:"))).toBe(true);
    expect(readHistory({ botId: "main", dataDir }).messages.some((message) => message.id.startsWith("say:"))).toBe(true);
  });

  it("ends the turn on ask_user and leaves the card open", async () => {
    registerFakeProvider();
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-fake-ask-stop-"));
    dataDirs.push(dataDir);
    const events: import("@pibot/protocol").ServerEvent[] = [];
    const gate = createAskUserGate({ repo: memoryCardsRepo(), onEvent: (event) => events.push(event) });
    const session = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      tools: [createAskUserTool({ botId: "main", gate })],
    });
    await session.prompt("帮我选一个");
    expect(events.some((event) => event.type === "ask.request")).toBe(true);
    expect(gate.openRequests()).toHaveLength(1);
    await session.dispose();
  });

  it("persists generate_image attachments in history after 画一只猫", async () => {
    registerFakeProvider();
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-fake-image-"));
    dataDirs.push(dataDir);
    mkdirSync(join(dataDir, "media"), { recursive: true });
    const session = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      tools: [
        createGenerateImageTool({
          fetch: async () => {
            throw new Error("network");
          },
          writeMedia: (fileName, bytes) => {
            writeFileSync(join(dataDir, "media", fileName), bytes);
            const attachment: Attachment = {
              kind: "image",
              url: `/api/v1/media/${fileName}`,
              name: fileName,
              mimeType: "image/png",
            };
            return attachment;
          },
          getConfig: () => undefined,
          fake: true,
          newId: () => "cat",
        }),
      ],
    });
    const liveEnds: ChatMessage[] = [];
    session.subscribe((event) => {
      if (event.type === "message.end" && event.message.role === "assistant") {
        liveEnds.push(event.message);
      }
    });
    await session.prompt("画一只猫");
    await session.dispose();

    const liveWithImage = liveEnds.filter((message) => (message.attachments?.length ?? 0) > 0);
    expect(liveWithImage).toHaveLength(1);
    expect(liveWithImage[0]?.attachments).toEqual([
      {
        kind: "image",
        url: "/api/v1/media/cat.png",
        name: "cat.png",
        mimeType: "image/png",
        generated: { toolCallId: expect.any(String), prompt: "一只猫" },
      },
    ]);

    const page = readHistory({ botId: "main", dataDir });
    const historyWithImage = page.messages.filter((message) => (message.attachments?.length ?? 0) > 0);
    expect(historyWithImage).toHaveLength(1);
    expect(historyWithImage[0]?.attachments).toEqual(liveWithImage[0]?.attachments);
  });

  it("retries once on a ready fallback model and switches back", async () => {
    registerFakeProvider();
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-fake-fallback-"));
    dataDirs.push(dataDir);
    setFakeProviderResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 unauthorized" }),
      fauxAssistantMessage("备用模型成功"),
    ]);
    const session = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      fallbackModel: "fake/fallback",
    });
    const events: import("@pibot/protocol").ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    await session.prompt("请回答");
    await session.dispose();

    expect(events).toContainEqual(
      expect.objectContaining({ type: "model.fallback", from: "fake/echo", to: "fake/fallback" }),
    );
    expect(events.some((event) => event.type === "message.end" && event.message.text.includes("备用模型成功"))).toBe(true);
  });

  it("falls back after a hung model request and its retry", async () => {
    registerFakeProvider();
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-fake-stall-"));
    dataDirs.push(dataDir);
    const hang = (): Promise<never> => new Promise(() => undefined);
    setFakeProviderResponses([hang, hang, fauxAssistantMessage("备用模型成功")]);
    const session = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      fallbackModel: "fake/fallback",
    });
    const events: import("@pibot/protocol").ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const reply = session.prompt("请回答");
      await vi.advanceTimersByTimeAsync(MODEL_FIRST_EVENT_MS * 2);
      await reply;
    } finally {
      vi.useRealTimers();
    }
    await session.dispose();

    expect(events).toContainEqual(expect.objectContaining({ type: "model.fallback", to: "fake/fallback" }));
    expect(events.some((event) => event.type === "message.end" && event.message.text.includes("备用模型成功"))).toBe(true);
  });

  it("tells the owner the model did not respond when there is no fallback", async () => {
    registerFakeProvider();
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-fake-stall-nofb-"));
    dataDirs.push(dataDir);
    const hang = (): Promise<never> => new Promise(() => undefined);
    setFakeProviderResponses([hang, hang]);
    const session = await createPiBotSession({ botId: "main", dataDir, model: "fake/echo" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const reply = session.prompt("请回答");
      const settled = expect(reply).rejects.toThrow("模型一直没有响应");
      await vi.advanceTimersByTimeAsync(MODEL_FIRST_EVENT_MS * 2);
      await settled;
    } finally {
      vi.useRealTimers();
    }
    expect(session.isRunning).toBe(false);
    await session.dispose();
  });

  it("does not count a long tool run as a model stall", async () => {
    registerFakeProvider();
    setFakeProviderResponses([
      fauxAssistantMessage([fauxToolCall("slow", {} as JsonObject, { id: "s1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("慢工具完成"),
    ]);
    const slow = defineTool({
      name: "slow",
      label: "慢工具",
      description: "测试工具",
      parameters: Type.Object({}),
      async execute() {
        await new Promise((resolve) => setTimeout(resolve, MODEL_FIRST_EVENT_MS * 3));
        return textToolResult("完成");
      },
    });
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-fake-stall-tool-"));
    dataDirs.push(dataDir);
    const session = await createPiBotSession({ botId: "main", dataDir, model: "fake/echo", tools: [slow] });
    const events: import("@pibot/protocol").ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const reply = session.prompt("跑慢工具");
      await vi.advanceTimersByTimeAsync(MODEL_FIRST_EVENT_MS * 3);
      await reply;
    } finally {
      vi.useRealTimers();
    }
    await session.dispose();

    expect(events.some((event) => event.type === "message.end" && event.message.text === "慢工具完成")).toBe(true);
  });

  it("surfaces the primary error when the fallback also fails", async () => {
    registerFakeProvider();
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-fake-fallback-fail-"));
    dataDirs.push(dataDir);
    setFakeProviderResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 primary" }),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 fallback" }),
    ]);
    const session = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      fallbackModel: "fake/fallback",
    });
    await expect(session.prompt("请回答")).rejects.toThrow("模型服务暂时不可用，请稍后重试。");
    await session.dispose();
  });

  it("sends mid-session skill additions as a hidden note and updates the prompt on compaction", async () => {
    registerFakeProvider();
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-fake-skills-"));
    dataDirs.push(dataDir);
    const skillsDir = join(dataDir, "skills");
    mkdirSync(join(skillsDir, "a"), { recursive: true });
    writeFileSync(join(skillsDir, "a", "SKILL.md"), "---\nname: a\ndescription: 技能甲\n---\n\n内容甲\n");
    mkdirSync(join(dataDir, "agent"), { recursive: true });
    writeFileSync(
      join(dataDir, "agent", "settings.json"),
      JSON.stringify({ compaction: { reserveTokens: 500, keepRecentTokens: 1 } }),
    );

    const textOf = (message: TranscriptContext["messages"][number] | undefined): string => {
      if (message === undefined) return "";
      if (typeof message.content === "string") return message.content;
      return message.content
        .map((block) => ("text" in block && typeof block.text === "string" ? block.text : ""))
        .join("\n");
    };
    const calls: { head: string; currentPrompt: string; systemCount: number; lastUser: string; allText: string }[] = [];
    const factory: import("@earendil-works/pi-ai/providers/faux").FauxResponseFactory = (context) => {
      const systems = context.messages.filter((message) => message.role === "system");
      const head = systems[0] === undefined ? "" : getSystemMessageText(systems[0]);
      if (head.includes("交接摘要")) {
        return fauxAssistantMessage("## 还欠着的\n无\n## 用户的要求和更正\n无\n## 用户近况\n无\n## 聊过的事\n无");
      }
      const users = context.messages.filter((message) => message.role === "user");
      calls.push({
        head,
        currentPrompt: getCurrentSystemPrompt(context.messages),
        systemCount: systems.length,
        lastUser: textOf(users.at(-1)),
        allText: context.messages.map(textOf).join("\n"),
      });
      return fauxAssistantMessage("收到");
    };
    setFakeProviderResponses([factory, factory, factory, factory]);

    const bash = defineTool({
      name: "bash",
      label: "bash",
      description: "测试命令工具",
      parameters: Type.Object({}),
      async execute() {
        return textToolResult("ok");
      },
    });
    const session = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      skillsDir,
      builtinSkills: true,
      tools: [bash],
    });
    await session.prompt("第一轮");

    mkdirSync(join(skillsDir, "b"), { recursive: true });
    writeFileSync(join(skillsDir, "b", "SKILL.md"), "---\nname: b\ndescription: 技能乙\n---\n\n内容乙\n");
    await session.prompt("第二轮");

    await session.compact();
    await session.prompt("第三轮");
    await session.dispose();

    expect(calls).toHaveLength(3);
    expect(calls[0]?.currentPrompt).toContain("<name>a</name>");
    expect(calls[0]?.currentPrompt).not.toContain("<name>b</name>");
    expect(calls[0]?.allText).not.toContain("技能有变化");
    expect(calls[1]?.systemCount).toBe(1);
    expect(calls[1]?.head).toBe(calls[0]?.head);
    expect(calls[1]?.lastUser).toContain("新增 b");
    expect(calls[2]?.currentPrompt).toContain("<name>b</name>");
    expect(calls[2]?.allText).not.toContain("技能有变化");
    expect(calls[2]?.allText).not.toContain("技能列表和系统提示");
  });

  it("does not retry after assistant text has streamed", async () => {
    registerFakeProvider();
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-fake-fallback-stream-"));
    dataDirs.push(dataDir);
    setFakeProviderResponses([
      fauxAssistantMessage("已经输出一部分", { stopReason: "error", errorMessage: "500 stream" }),
      fauxAssistantMessage("不应出现"),
    ]);
    const session = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      fallbackModel: "fake/fallback",
    });
    const events: import("@pibot/protocol").ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    await expect(session.prompt("请回答")).rejects.toThrow("模型服务暂时不可用，请稍后重试。");
    expect(events.some((event) => event.type === "model.fallback")).toBe(false);
    await session.dispose();
  });

  it("ends a run at the step limit with the unfinished note last", async () => {
    registerFakeProvider();
    setFakeProviderResponses(
      Array.from({ length: MAX_STEPS_PER_RUN + 5 }, (_, index) =>
        fauxAssistantMessage(
          [
            { type: "text", text: "继续" },
            fauxToolCall("probe", { n: index } as JsonObject, { id: `p${String(index)}` }),
          ],
          { stopReason: "toolUse" },
        ),
      ),
    );
    const probe = defineTool({
      name: "probe",
      label: "探针",
      description: "测试步数上限",
      parameters: Type.Object({ n: Type.Number() }),
      async execute() {
        return textToolResult("ok");
      },
    });
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-fake-step-limit-"));
    dataDirs.push(dataDir);
    const session = await createPiBotSession({ botId: "main", dataDir, model: "fake/echo", tools: [probe] });
    await session.prompt("一直做").catch(() => undefined);
    await session.dispose();

    const page = readHistory({ botId: "main", dataDir });
    expect(page.messages.at(-1)).toMatchObject({ role: "assistant", text: STEP_LIMIT_NOTE });
  });

  it("runs a tool called before any text, without an extra model round trip", async () => {
    registerFakeProvider();
    setFakeProviderResponses([
      fauxAssistantMessage([fauxToolCall("probe", {} as JsonObject, { id: "p1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("工具结果已处理"),
    ]);
    const probe = defineTool({
      name: "probe",
      label: "探针",
      description: "测试工具",
      parameters: Type.Object({}),
      async execute() {
        return textToolResult("探针已执行");
      },
    });
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-fake-gate-"));
    dataDirs.push(dataDir);
    const session = await createPiBotSession({ botId: "main", dataDir, model: "fake/echo", tools: [probe] });
    const events: import("@pibot/protocol").ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    await session.prompt("执行探针");
    await session.dispose();

    const probeUpdates = events.filter((event) => event.type === "tool.update" && event.tool.id === "p1");
    const probeUpdate = probeUpdates[probeUpdates.length - 1];
    expect(probeUpdate?.type === "tool.update" && probeUpdate.tool.status).toBe("ok");
    expect(events.some((event) => event.type === "message.end" && event.message.text === "工具结果已处理")).toBe(true);
  });

  it("drops a moderation-blocked turn from model context while keeping it in history", async () => {
    registerFakeProvider();
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-fake-content-filter-"));
    dataDirs.push(dataDir);
    const seenUserTexts: string[] = [];
    setFakeProviderResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: '400: {"error":{"message":"Content Exists Risk"}}' }),
      (context) => {
        for (const message of context.messages) {
          if (message.role !== "user") continue;
          const text =
            typeof message.content === "string"
              ? message.content
              : message.content
                  .flatMap((block) => (block.type === "text" ? [block.text] : []))
                  .join("\n");
          seenUserTexts.push(text);
        }
        return fauxAssistantMessage("好");
      },
    ]);
    const session = await createPiBotSession({ botId: "main", dataDir, model: "fake/echo" });
    await expect(session.prompt("敏感原文")).rejects.toThrow(
      "这一轮被模型服务商的内容审核拦下了，模型之后不会再看到它。换个说法再试，或到「设置 → 模型与密钥」换个模型。",
    );
    await session.prompt("换个说法");
    await session.dispose();

    expect(seenUserTexts.some((text) => text.includes("敏感原文"))).toBe(false);
    expect(seenUserTexts.some((text) => text.includes("换个说法"))).toBe(true);
    const page = readHistory({ botId: "main", dataDir });
    expect(page.messages.some((message) => message.role === "user" && message.text.includes("敏感原文"))).toBe(true);
  });
});
