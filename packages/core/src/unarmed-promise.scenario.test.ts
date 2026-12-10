import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject, TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createPiBotSession } from "./bot-session.js";
import { registerFakeProvider, setFakeProviderResponses } from "./fake-provider.js";
import { readHistory } from "./history.js";
import { UNARMED_PROMISE_NOTE } from "./later-promise.js";
import { textToolResult } from "./tools/result.js";

const dataDirs: string[] = [];

afterEach(() => {
  for (const dataDir of dataDirs.splice(0)) rmSync(dataDir, { recursive: true, force: true });
});

function newDataDir(): string {
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-scen-promise-"));
  dataDirs.push(dataDir);
  return dataDir;
}

/** Stands in for ssh: sends a command to another machine, or starts a background wait there. */
const remote = defineTool({
  name: "ssh",
  label: "远程",
  description: "测试用：在远程电脑上跑命令",
  parameters: Type.Object({ host: Type.String(), command: Type.String(), background: Type.Optional(Type.Boolean()) }),
  async execute(_id, params) {
    return textToolResult(params.background === true ? "已在后台启动（任务 j1）。结束时会自动叫醒你。" : "ok");
  },
});

const PROMISE = "已给 claude 发了 /compact，正在压缩它的上下文。等它压完，我就把审查全项目的要求发过去。";
const ARMED = "已挂上等待：claude 压完会叫醒我，我再把审查要求发过去。";

describe("a reply that promises a later step with nothing armed", () => {
  it("gets one more step to arm a wake; the note reaches the model, not the owner", async () => {
    registerFakeProvider();
    const contexts: string[] = [];
    const record =
      (reply: () => ReturnType<typeof fauxAssistantMessage>): FauxResponseStep =>
      (context: TranscriptContext) => {
        contexts.push(JSON.stringify(context.messages));
        return reply();
      };
    setFakeProviderResponses([
      record(() =>
        fauxAssistantMessage([fauxToolCall("ssh", { host: "dev-box", command: "tmux send-keys -t claude /compact Enter" } as JsonObject, { id: "s1" })], {
          stopReason: "toolUse",
        }),
      ),
      record(() => fauxAssistantMessage(PROMISE)),
      record(() =>
        fauxAssistantMessage(
          [fauxToolCall("ssh", { host: "dev-box", command: "until claude-idle; do sleep 20; done", background: true } as JsonObject, { id: "s2" })],
          { stopReason: "toolUse" },
        ),
      ),
      record(() => fauxAssistantMessage(ARMED)),
    ]);
    const dataDir = newDataDir();
    const session = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      tools: [remote],
      getOpenWork: () => "",
    });
    await session.prompt("让 claude 先压缩上下文，然后审查全项目");
    await session.dispose();

    expect(contexts).toHaveLength(4);
    expect(contexts.slice(0, 2).every((text) => !text.includes(UNARMED_PROMISE_NOTE))).toBe(true);
    expect(contexts[2]).toContain(UNARMED_PROMISE_NOTE);
    const replies = readHistory({ botId: "main", dataDir })
      .messages.filter((message) => message.role === "assistant")
      .map((message) => message.text);
    expect(replies).toContain(PROMISE);
    expect(replies.at(-1)).toBe(ARMED);
    expect(JSON.stringify(readHistory({ botId: "main", dataDir }))).not.toContain(UNARMED_PROMISE_NOTE);
  });

  it("adds nothing the owner can see when the model keeps its reply with NO_REPLY", async () => {
    registerFakeProvider();
    setFakeProviderResponses([fauxAssistantMessage(PROMISE), fauxAssistantMessage("NO_REPLY")]);
    const dataDir = newDataDir();
    const session = await createPiBotSession({ botId: "main", dataDir, model: "fake/echo", tools: [remote], getOpenWork: () => "" });
    const shown: string[] = [];
    session.subscribe((event) => {
      if (event.type === "message.end" && event.message.role !== "user" && event.message.text.trim() !== "") shown.push(event.message.text);
    });
    await session.prompt("让 claude 先压缩上下文，然后审查全项目");
    await session.dispose();
    expect(shown).toEqual([PROMISE]);
    const rows = readHistory({ botId: "main", dataDir }).messages.filter((message) => message.role !== "user");
    expect(rows.map((message) => message.text)).toEqual([PROMISE]);
  });

  it("ends the run as before when a job is already open to wake the bot", async () => {
    registerFakeProvider();
    let calls = 0;
    setFakeProviderResponses([
      () => {
        calls += 1;
        return fauxAssistantMessage(PROMISE);
      },
      () => {
        calls += 1;
        return fauxAssistantMessage("不该有这一步");
      },
    ]);
    const session = await createPiBotSession({
      botId: "main",
      dataDir: newDataDir(),
      model: "fake/echo",
      tools: [remote],
      getOpenWork: () => "进行中：等 claude 压缩（14:36 起）",
    });
    await session.prompt("让 claude 先压缩上下文，然后审查全项目");
    await session.dispose();
    expect(calls).toBe(1);
  });
});
