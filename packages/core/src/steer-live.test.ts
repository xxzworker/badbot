import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import type { ServerEvent } from "@pibot/protocol";
import { createPiBotSession } from "./bot-session.js";
import { registerFakeProvider, setFakeProviderResponses } from "./fake-provider.js";
import { sessionFilePath } from "./paths.js";
import { textToolResult } from "./tools/result.js";
import { STEER_PREFIX, stripSteerPrefix } from "./steer.js";

const dataDirs: string[] = [];

afterEach(() => {
  for (const dataDir of dataDirs.splice(0)) rmSync(dataDir, { recursive: true, force: true });
});

type ScriptMessage = TranscriptContext["messages"][number];

function textOf(message: ScriptMessage): string {
  if (message.role === "toolResult") {
    return message.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("\n");
  }
  const content = message.content;
  if (typeof content === "string") return content;
  return content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

/** What the model saw on one call: role plus visible text, in transcript order. */
function snapshot(context: TranscriptContext): Array<{ role: string; text: string }> {
  return context.messages.map((message) => ({ role: message.role, text: textOf(message) }));
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A tool that keeps running until the test lets it finish, so a steer can arrive mid-batch. */
function slowTool(hooks: { onStart: () => void; release: Promise<void>; onFinish: () => void }) {
  return defineTool({
    name: "slow_probe",
    label: "慢工具",
    description: "测试用慢工具，跑完返回一句话",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, signal) {
      hooks.onStart();
      const aborted = new Promise<"aborted">((resolve) => {
        signal?.addEventListener("abort", () => resolve("aborted"), { once: true });
      });
      const outcome = await Promise.race([hooks.release.then(() => "released" as const), aborted]);
      if (outcome === "aborted") throw new Error("用户中断了这轮");
      hooks.onFinish();
      return textToolResult("慢工具跑完了");
    },
  });
}

function toolUpdates(events: ServerEvent[]): Array<{ name: string; status: string }> {
  return events.flatMap((event) => (event.type === "tool.update" ? [{ name: event.tool.name, status: event.tool.status }] : []));
}

describe("steer injected into a running turn", () => {
  it("waits for the running tool batch, then reaches the next model call with the new prefix", async () => {
    registerFakeProvider();
    const started = deferred();
    const release = deferred();
    let toolFinished = false;
    const firstCallTexts: string[] = [];
    const script: FauxResponseStep[] = [
      (context, _options, state) => {
        firstCallTexts.push(textOf(context.messages[context.messages.length - 1] as ScriptMessage));
        expect(state.callCount).toBe(1);
        return fauxAssistantMessage([fauxToolCall("slow_probe", {} as JsonObject, { id: "s1" })], {
          stopReason: "toolUse",
        });
      },
      (context) => {
        // Second model call of the run: the tool batch is over and the steer is in the transcript.
        expect(toolFinished).toBe(true);
        expect(context.messages.slice(-2).map((message) => message.role)).toEqual(["toolResult", "user"]);
        const steer = context.messages[context.messages.length - 1] as ScriptMessage;
        expect(steer.role).toBe("user");
        expect(textOf(steer).startsWith(STEER_PREFIX)).toBe(true);
        expect(stripSteerPrefix(textOf(steer))).toBe("改用 JWT");
        expect(firstCallTexts).toHaveLength(1);
        expect(firstCallTexts[0]).toContain("跑一下");
        expect(firstCallTexts[0]).not.toContain(STEER_PREFIX);
        return fauxAssistantMessage("接着做完了");
      },
    ];
    setFakeProviderResponses(script);

    const dataDir = mkdtempSync(join(tmpdir(), "pibot-steer-inject-"));
    dataDirs.push(dataDir);
    const session = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      tools: [slowTool({ onStart: started.resolve, release: release.promise, onFinish: () => (toolFinished = true) })],
    });
    const events: ServerEvent[] = [];
    session.subscribe((event) => events.push(event));

    const run = session.prompt("跑一下");
    await started.promise;
    expect(session.isRunning).toBe(true);

    // The steer resolves once the merge window flushed it into the running turn; the tool is
    // still hanging at that point, so the injection must be waiting for the tool batch to end.
    await session.steer("改用 JWT");
    expect(toolFinished).toBe(false);
    expect(firstCallTexts).toHaveLength(1);

    release.resolve();
    await run;
    await session.dispose();

    const updates = toolUpdates(events);
    expect(updates.filter((update) => update.name === "slow_probe")).toEqual([
      { name: "slow_probe", status: "running" },
      { name: "slow_probe", status: "ok" },
    ]);
    const assistantTexts = events.flatMap((event) =>
      event.type === "message.end" && event.message.role === "assistant" ? [event.message.text] : [],
    );
    expect(assistantTexts).toContain("接着做完了");
    expect(session.isRunning).toBe(false);
  }, 20_000);
});

describe("owner waiting on a real pi session", () => {
  // A long command moves to the background on this; a steer pi never let go of would move every
  // later one too.
  it("is true while the steer waits for the tool batch and false once pi hands it over", async () => {
    registerFakeProvider();
    const started = deferred();
    const release = deferred();
    const seen: boolean[] = [];
    let session: Awaited<ReturnType<typeof createPiBotSession>> | undefined;
    setFakeProviderResponses([
      fauxAssistantMessage([fauxToolCall("slow_probe", {} as JsonObject, { id: "s1" })], { stopReason: "toolUse" }),
      () => {
        seen.push(session?.ownerWaiting?.() === true);
        return fauxAssistantMessage("收到");
      },
    ]);
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-steer-waiting-"));
    dataDirs.push(dataDir);
    session = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      tools: [slowTool({ onStart: started.resolve, release: release.promise, onFinish: () => undefined })],
    });
    const run = session.prompt("跑一下");
    await started.promise;
    expect(session.ownerWaiting?.()).toBe(false);
    await session.steer("改用 JWT");
    expect(session.ownerWaiting?.()).toBe(true);
    release.resolve();
    await run;
    expect(seen).toEqual([false]);
    expect(session.ownerWaiting?.()).toBe(false);
    await session.dispose();
  }, 20_000);
});

describe("interrupt mode aborting a running turn", () => {
  it("records the interrupted tool call in the session transcript", async () => {
    registerFakeProvider();
    const started = deferred();
    // Never released: only the abort can end the tool.
    const release = new Promise<void>(() => undefined);
    setFakeProviderResponses([
      fauxAssistantMessage([fauxToolCall("slow_probe", {} as JsonObject, { id: "s1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("不应该跑到这里"),
    ]);

    const dataDir = mkdtempSync(join(tmpdir(), "pibot-steer-abort-"));
    dataDirs.push(dataDir);
    const session = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      tools: [slowTool({ onStart: started.resolve, release, onFinish: () => undefined })],
    });
    const events: ServerEvent[] = [];
    session.subscribe((event) => events.push(event));

    const run = session.prompt("跑一下");
    await started.promise;
    const aborting = session.abort();
    await aborting;
    await run;
    await session.dispose();

    const updates = toolUpdates(events);
    expect(updates.filter((update) => update.name === "slow_probe")).toEqual([
      { name: "slow_probe", status: "running" },
      { name: "slow_probe", status: "error" },
    ]);

    const lines = readFileSync(sessionFilePath(dataDir, "main"), "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const entries: Array<Record<string, unknown>> = lines.flatMap((entry) => {
      const message = entry["message"];
      return typeof message === "object" && message !== null ? [message as Record<string, unknown>] : [];
    });
    const call = entries.find((entry) => entry["role"] === "assistant" && JSON.stringify(entry).includes("slow_probe"));
    const result = entries.find((entry) => entry["role"] === "toolResult");
    // An interrupted batch keeps its call and error tool result; the watchdog closes the
    // already-aborted next request as a cancellation without waiting for its provider.
    expect(call).toMatchObject({ stopReason: "toolUse" });
    expect(result).toMatchObject({ toolName: "slow_probe", toolCallId: "s1", isError: true });
    expect(JSON.stringify(result?.["content"])).toContain("用户中断了这轮");
    const afterAbort = entries[entries.findIndex((entry) => entry === result) + 1];
    expect(afterAbort).toMatchObject({
      role: "assistant",
      stopReason: "aborted",
      errorMessage: "This operation was aborted",
    });
  }, 20_000);
});
