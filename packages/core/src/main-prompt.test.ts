import { memoryCardsRepo } from "./store/test-helpers.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { ServerEvent } from "@pibot/protocol";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createPiBotSession, DEFAULT_SYSTEM_PROMPT } from "./bot-session.js";
import { registerFakeProvider, setFakeProviderResponses } from "./fake-provider.js";
import { readHistory } from "./history.js";
import { AGENT_RUNTIME_PROMPT_SECTIONS, ASK_USER_PROMPT_SECTION, DELIVERY_PROMPT_SECTION } from "./prompts.js";
import { createAskUserGate, createAskUserTool } from "./tools/ask-user.js";
import { textToolResult } from "./tools/result.js";

/**
 * The main prompt against the behaviours a persistent bot should show: say what you are about to do
 * before working, ask with a card when the choice is the owner's, and answer with the result
 * itself. Each scenario drives the real pibot session on the deterministic fake model.
 */

const dataDirs: string[] = [];

afterEach(() => {
  for (const dataDir of dataDirs.splice(0)) rmSync(dataDir, { recursive: true, force: true });
});

function newDataDir(name: string): string {
  const dataDir = mkdtempSync(join(tmpdir(), `pibot-main-prompt-${name}-`));
  dataDirs.push(dataDir);
  return dataDir;
}

function assistantTexts(events: readonly ServerEvent[]): string[] {
  return events.flatMap((event) =>
    event.type === "message.end" && event.message.role === "assistant" ? [event.message.text] : [],
  );
}

function firstIndex(events: readonly ServerEvent[], match: (event: ServerEvent) => boolean): number {
  return events.findIndex(match);
}

describe("default system prompt", () => {
  it("keeps the persona and the reply shape, and leaves delivery rules to their own section", () => {
    expect(DEFAULT_SYSTEM_PROMPT).toContain("你是 BadBot");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("先给结论");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("不用标题、加粗、表格");
    // Delivery rules live in DELIVERY_PROMPT_SECTION only; the base prompt must not repeat them.
    expect(DEFAULT_SYSTEM_PROMPT).not.toContain("最后一条");
    expect(DEFAULT_SYSTEM_PROMPT).not.toContain("已完成");
    expect(DELIVERY_PROMPT_SECTION).toContain("最后一条就是结果本身");
    expect(AGENT_RUNTIME_PROMPT_SECTIONS).toContain(DELIVERY_PROMPT_SECTION);
    // Uncertainty: look it up, and say so instead of guessing.
    expect(DEFAULT_SYSTEM_PROMPT).toContain("不确定的事先查");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("不要猜");
    // 243 chars before the dedup; the base prompt may get shorter, never longer.
    expect(DEFAULT_SYSTEM_PROMPT.length).toBeLessThanOrEqual(243);
  });
});

describe("main prompt scenarios", () => {
  it("says what it is about to do before it calls a tool", async () => {
    registerFakeProvider();
    const dataDir = newDataDir("say-first");
    setFakeProviderResponses([
      fauxAssistantMessage(
        [
          fauxText("我先看看工作区里有哪些文件。"),
          fauxToolCall("read_notes", {} as JsonObject, { id: "call-1" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("看完了：三处要改。"),
    ]);
    const readNotes = defineTool({
      name: "read_notes",
      label: "读笔记",
      description: "测试工具",
      parameters: Type.Object({}),
      async execute() {
        return textToolResult("笔记内容");
      },
    });
    const session = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      promptSections: [...AGENT_RUNTIME_PROMPT_SECTIONS],
      tools: [readNotes],
    });
    const events: ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    await session.prompt("帮我看看笔记");
    await session.dispose();

    const said = firstIndex(
      events,
      (event) => event.type === "message.end" && event.message.role === "assistant" && event.message.text === "我先看看工作区里有哪些文件。",
    );
    const ran = firstIndex(events, (event) => event.type === "tool.update");
    expect(said).toBeGreaterThanOrEqual(0);
    // The sentence reaches the owner as its own bubble before the tool step is folded in.
    expect(ran).toBeGreaterThan(said);
    expect(assistantTexts(events).at(-1)).toBe("看完了：三处要改。");
    expect(DELIVERY_PROMPT_SECTION).toContain("先用一句话告诉用户你去做什么");
  });

  it("asks with a card when the choice is the owner's, not with a closing question", async () => {
    registerFakeProvider();
    const dataDir = newDataDir("ask-first");
    setFakeProviderResponses([
      fauxAssistantMessage(
        [
          fauxToolCall(
            "ask_user",
            {
              question: "整理成哪种格式？",
              options: ["周报", "清单"],
            } as JsonObject,
            { id: "call-ask" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("好，按周报格式整理好了。"),
    ]);
    const cardEvents: ServerEvent[] = [];
    const wakes: string[] = [];
    const gate = createAskUserGate({
      repo: memoryCardsRepo(),
      onEvent: (event) => cardEvents.push(event),
      wake: (_target, text) => wakes.push(text),
    });
    const session = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      promptSections: [...AGENT_RUNTIME_PROMPT_SECTIONS],
      tools: [createAskUserTool({ botId: "main", gate })],
    });
    const events: ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    // The card ends the turn; the owner answers later and that answer starts the next one.
    await session.prompt("把这周的记录整理一下");
    const request = cardEvents.find(
      (event): event is Extract<ServerEvent, { type: "ask.request" }> => event.type === "ask.request",
    );
    expect(request).toMatchObject({ question: "整理成哪种格式？", options: ["周报", "清单"] });
    expect(assistantTexts(events).filter((text) => text !== "")).toEqual([]);
    expect(gate.resolve(request?.askId ?? "", "周报")).toBe(true);
    for (const text of wakes) await session.followUp(text);
    await session.dispose();

    // The question is a card, not prose the owner has to answer in a sentence.
    expect(assistantTexts(events).some((text) => text.includes("整理成哪种格式"))).toBe(false);
    expect(assistantTexts(events).at(-1)).toBe("好，按周报格式整理好了。");
    // The hidden answer never shows as an owner bubble, live or after a reload.
    expect(events.some((event) => event.type === "message.end" && event.message.role === "user" && event.message.text.includes("[CARD]"))).toBe(false);
    expect(readHistory({ botId: "main", dataDir }).messages.some((message) => message.text.includes("[CARD]"))).toBe(false);
    expect(ASK_USER_PROMPT_SECTION).toContain("2 到 4 个选项");
  });

  it("answers with the conclusion and adds no opener of its own", async () => {
    registerFakeProvider();
    const dataDir = newDataDir("answer-first");
    setFakeProviderResponses([fauxAssistantMessage("明天有雨，带伞。")]);
    const session = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      promptSections: [...AGENT_RUNTIME_PROMPT_SECTIONS],
    });
    const events: ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    await session.prompt("明天要带伞吗");
    await session.dispose();

    expect(assistantTexts(events)).toEqual(["明天有雨，带伞。"]);
    expect(events.some((event) => event.type === "tool.update")).toBe(false);
    const stored = readHistory({ botId: "main", dataDir }).messages.filter((message) => message.role === "assistant");
    expect(stored.map((message) => message.text)).toEqual(["明天有雨，带伞。"]);
  });
});
