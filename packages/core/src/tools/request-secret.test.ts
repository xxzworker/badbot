import { describe, expect, it } from "vitest";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ServerEvent } from "@pibot/protocol";
import { createActivityTracker } from "../activity.js";
import {
  REQUEST_SECRET_KEY_MAX,
  REQUEST_SECRET_OPEN_RESULT,
  REQUEST_SECRET_TOOL_NAME,
  createRequestSecretGate,
  createRequestSecretTool,
  secretOutcomeText,
} from "./request-secret.js";
import { isCardAnswerText, isOpenCardResult, type CardTarget } from "./owner-card.js";
import { enterRoomTurn } from "../rooms/turn-context.js";
import { memoryCardsRepo } from "../store/test-helpers.js";
import { CardsRepo } from "../store/cards-repo.js";

type ExecuteContext = Parameters<ReturnType<typeof createRequestSecretTool>["execute"]>[4];
const context = undefined as unknown as ExecuteContext;

function setup(repo: CardsRepo = memoryCardsRepo()) {
  const events: ServerEvent[] = [];
  const wakes: Array<{ target: CardTarget; text: string }> = [];
  const saved: Array<[string, string, string | undefined]> = [];
  const gate = createRequestSecretGate({
    repo,
    onEvent: (event) => events.push(event),
    wake: (target, text) => wakes.push({ target, text }),
    onSaveSecret: (key, value, site) => {
      saved.push([key, value, site]);
    },
  });
  return { repo, events, wakes, saved, gate };
}

describe("SecretRequestGate", () => {
  it("preserves surrounding whitespace in a provided secret", async () => {
    const { gate, saved } = setup();
    gate.open({ botId: "main", secretId: "spaces", keyName: "PASSWORD" });
    const value = " \t pass with spaces \n ";
    expect(await gate.resolve("spaces", { value })).toBe(true);
    expect(saved).toEqual([["PASSWORD", value, undefined]]);
  });

  it("accepts only one response while a secret save is in flight", async () => {
    const repo = memoryCardsRepo();
    let finishSave = (): void => undefined;
    const saving = new Promise<void>((resolve) => { finishSave = resolve; });
    const saved: string[] = [];
    const gate = createRequestSecretGate({
      repo,
      onSaveSecret: async (_key, value) => {
        saved.push(value);
        await saving;
      },
    });
    gate.open({ botId: "main", secretId: "concurrent", keyName: "K" });
    const first = gate.resolve("concurrent", { value: "first" });
    const duplicate = gate.resolve("concurrent", { value: "second" });
    const cancellation = gate.resolve("concurrent", { decision: "cancelled" });
    finishSave();
    expect(await first).toBe(true);
    expect(await duplicate).toBe(false);
    expect(await cancellation).toBe(false);
    expect(saved).toEqual(["first"]);
    expect(gate.card("concurrent")?.status).toBe("provided");
  });

  it("allows retrying a secret response after saving fails", async () => {
    let attempts = 0;
    const gate = createRequestSecretGate({
      repo: memoryCardsRepo(),
      onSaveSecret: () => {
        if (attempts++ === 0) throw new Error("save failed");
      },
    });
    gate.open({ botId: "main", secretId: "retry", keyName: "K" });
    await expect(gate.resolve("retry", { value: "value" })).rejects.toThrow("save failed");
    expect(await gate.resolve("retry", { value: "value" })).toBe(true);
  });

  it("saves the secret, wakes the bot without the value, and never leaks it", async () => {
    const { events, wakes, saved, gate } = setup();
    const fakeSecret = "fake-secret-value-123456";
    gate.open({ botId: "main", secretId: "sec-1", keyName: "OPENAI_API_KEY", reason: "测试用" });
    expect(events[0]).toEqual({
      type: "secret.request",
      secretId: "sec-1",
      botId: "main",
      keyName: "OPENAI_API_KEY",
      reason: "测试用",
    });
    expect(await gate.resolve("sec-1", { decision: "provided", value: fakeSecret })).toBe(true);
    expect(await gate.resolve("sec-1", { decision: "provided", value: fakeSecret })).toBe(false);
    expect(saved).toEqual([["OPENAI_API_KEY", fakeSecret, undefined]]);
    expect(events.at(-1)).toEqual({ type: "secret.resolved", secretId: "sec-1", decision: "provided" });
    expect(wakes).toEqual([{ target: { botId: "main" }, text: secretOutcomeText("OPENAI_API_KEY", true) }]);
    expect(isCardAnswerText(wakes[0]?.text ?? "")).toBe(true);
    expect(JSON.stringify(events).includes(fakeSecret)).toBe(false);
    expect(JSON.stringify(wakes).includes(fakeSecret)).toBe(false);
    expect(JSON.stringify(gate.card("sec-1")).includes(fakeSecret)).toBe(false);
  });

  it("a cancel also wakes the bot, saying nothing was provided", async () => {
    const { events, wakes, saved, gate } = setup();
    gate.open({ botId: "main", secretId: "sec-2", keyName: "K" });
    expect(await gate.resolve("sec-2", { decision: "cancelled" })).toBe(true);
    expect(saved).toEqual([]);
    expect(events.at(-1)).toEqual({ type: "secret.resolved", secretId: "sec-2", decision: "cancelled" });
    expect(wakes[0]?.text).toBe(secretOutcomeText("K", false));
  });

  it("refuses an empty value and keeps the card open", async () => {
    const { gate } = setup();
    gate.open({ botId: "main", secretId: "sec-3", keyName: "K" });
    expect(await gate.resolve("sec-3", { decision: "provided", value: "  " })).toBe(false);
    expect(gate.openRequests().map((request) => request.secretId)).toEqual(["sec-3"]);
  });

  it("stays open through a restart and is dropped only by a reset, without a wake", async () => {
    const first = setup();
    first.gate.open({ botId: "main", secretId: "sec-4", keyName: "K" });
    const second = setup(first.repo);
    expect(second.gate.openRequests().map((request) => request.secretId)).toEqual(["sec-4"]);
    expect(second.gate.skipPending("main", "private")).toBe(1);
    expect(second.events.at(-1)).toEqual({ type: "secret.resolved", secretId: "sec-4", decision: "skipped" });
    expect(await second.gate.resolve("sec-4", { decision: "provided", value: "v" })).toBe(false);
    expect(second.wakes).toEqual([]);
  });
});

describe("request_secret site binding", () => {
  it("normalizes the site, shows it on the card and saves it with the value", async () => {
    const { events, saved, gate } = setup();
    const tool = createRequestSecretTool({ botId: "main", gate });
    await tool.execute("sec-site", { keyName: "GH_PW", reason: "登录", site: "https://www.GitHub.com/login" }, undefined, undefined, context);
    expect(events.find((event) => event.type === "secret.request")).toMatchObject({ reason: "登录（仅用于 github.com）" });
    await gate.resolve("sec-site", { decision: "provided", value: "pw" });
    expect(saved).toEqual([["GH_PW", "pw", "github.com"]]);
  });

  it("rejects a site that is not a host name", async () => {
    const { gate } = setup();
    const tool = createRequestSecretTool({ botId: "main", gate });
    await expect(tool.execute("c", { keyName: "K", site: "不是网址" }, undefined, undefined, context)).rejects.toThrow("site");
  });
});

describe("createRequestSecretTool", () => {
  it("opens the card and ends the turn at once", async () => {
    const { events, gate } = setup();
    const tool = createRequestSecretTool({ botId: "main", gate });
    expect(tool.name).toBe(REQUEST_SECRET_TOOL_NAME);
    const result = await tool.execute("call-1", { keyName: "OPENAI_KEY", reason: "测试" }, undefined, undefined, context);
    expect(result.terminate).toBe(true);
    expect(isOpenCardResult(result)).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: REQUEST_SECRET_OPEN_RESULT }]);
    expect(events[0]).toMatchObject({ type: "secret.request", secretId: "call-1" });
  });

  it("validates keyName length and emptiness", async () => {
    const { gate } = setup();
    const tool = createRequestSecretTool({ botId: "main", gate });
    await expect(tool.execute("call-2", { keyName: "  " }, undefined, undefined, context)).rejects.toThrow("密钥名称不能为空");
    await expect(
      tool.execute("call-3", { keyName: "k".repeat(REQUEST_SECRET_KEY_MAX + 1) }, undefined, undefined, context),
    ).rejects.toThrow("密钥名称不能为空");
  });

  it("does not open a card when the turn is already stopped", async () => {
    const { events, gate } = setup();
    const tool = createRequestSecretTool({ botId: "main", gate });
    const stopped = new AbortController();
    stopped.abort();
    await expect(tool.execute("call-stopped", { keyName: "KEY" }, stopped.signal, undefined, context)).rejects.toThrow(/abort/i);
    expect(events).toEqual([]);
  });
});

describe("activity tracking for request_secret", () => {
  it("switches to waiting_input on tool_execution_start for request_secret", () => {
    const tracker = createActivityTracker();
    const activity = tracker.onPiEvent({
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "request_secret",
      args: { keyName: "DEEPSEEK_API_KEY" },
    } as unknown as AgentSessionEvent);
    expect(activity).toMatchObject({ kind: "waiting_input" });
  });
});

describe("SecretRequestGate: a card raised inside a group turn", () => {
  it("carries the room, outlives private and group messages, and answers in the group", async () => {
    const { events, wakes, gate } = setup();
    const leave = enterRoomTurn("main", "team");
    gate.open({ botId: "main", secretId: "g1", keyName: "KEY" });
    leave();
    expect(events[0]).toMatchObject({ type: "secret.request", roomId: "team" });
    expect(gate.skipPending("main", "private")).toBe(0);
    expect(await gate.resolve("g1", { decision: "provided", value: "v" })).toBe(true);
    expect(wakes[0]?.target).toEqual({ botId: "main", roomId: "team" });
  });
});
