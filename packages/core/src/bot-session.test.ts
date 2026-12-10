import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPiBotSession, DEFAULT_SYSTEM_PROMPT, type BotSession } from "./bot-session.js";
import {
  applyContextBudget,
  BAILIAN_PROVIDER_ID,
  buildCustomModel,
  DEFAULT_MODEL_ID,
  isBailianCompatibleBaseUrl,
  listChatModels,
  resolveChatModel,
  resolveDeepSeekModel,
  stripModelProviderPrefix,
} from "./models.js";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { sessionFilePath } from "./paths.js";

/**
 * These tests exercise the real pi wiring but never the network: without a key
 * pi refuses to start a turn, which is exactly the preflight we assert here.
 * With a key present the prompt would hit DeepSeek, so the case is skipped.
 */
const hasKey = (process.env["DEEPSEEK_API_KEY"] ?? "") !== "";

let dataDir = "";
let session: BotSession | undefined;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "pibot-session-"));
});

afterEach(async () => {
  await session?.dispose();
  session = undefined;
  await rm(dataDir, { recursive: true, force: true });
});

describe("applyContextBudget", () => {
  it("caps large windows so auto-compaction fires at the budget", () => {
    const model = resolveChatModel(DEFAULT_MODEL_ID);
    expect(model.contextWindow).toBeGreaterThan(128_000);
    expect(applyContextBudget(model, 128_000).contextWindow).toBe(128_000);
    expect(model.contextWindow).toBeGreaterThan(128_000);
    const small = { ...model, contextWindow: 64_000 };
    expect(applyContextBudget(small, 128_000)).toBe(small);
    expect(applyContextBudget(model, 0)).toBe(model);
  });
});

describe("resolveDeepSeekModel", () => {
  it("resolves the default chat model from pi-ai's catalog", () => {
    const model = resolveChatModel(DEFAULT_MODEL_ID);
    expect(model.id).toBe("deepseek-v4.1-flash");
    expect(model.provider).toBe("opencode-go");
    expect(model.api).toBe("openai-completions");
    // A bot saved before the default moved still resolves through DeepSeek's catalog.
    expect(resolveChatModel("deepseek-flash").provider).toBe("deepseek");
  });

  it("accepts a provider/model id and lists chat models", () => {
    expect(stripModelProviderPrefix("deepseek/deepseek-flash")).toBe("deepseek-flash");
    expect(resolveDeepSeekModel("deepseek/deepseek-flash").id).toBe("deepseek-flash");
    const models = listChatModels();
    expect(models.some((model) => model.id === "deepseek/deepseek-flash")).toBe(true);
    expect(models.every((model) => model.provider === "deepseek")).toBe(true);
  });

  it("rejects an unknown model id and lists what is available", () => {
    expect(() => resolveDeepSeekModel("deepseek-chat")).toThrow(/Unknown DeepSeek model/);
    expect(() => resolveDeepSeekModel("deepseek-chat")).toThrow(/deepseek-flash/);
  });

  it("lists every pi-ai catalog model for ready providers and a custom slot", () => {
    const models = listChatModels({
      readyProviders: ["deepseek", "openai", "custom"],
      custom: { baseUrl: "http://127.0.0.1:11434/v1", modelId: "llama3" },
    });
    expect(models.some((model) => model.id === "deepseek/deepseek-flash")).toBe(true);
    expect(models.some((model) => model.provider === "openai")).toBe(true);
    expect(models).toContainEqual(
      expect.objectContaining({ id: "custom/llama3", provider: "custom", supportsImages: false }),
    );
    expect(models.filter((model) => model.provider === "openai").length).toBe(getBuiltinModels("openai").length);
  });

  it("builds a custom OpenAI-compatible model and resolves custom/<id>", () => {
    const model = buildCustomModel({ baseUrl: "http://ollama.example.test/v1/", modelId: "qwen" });
    expect(model.provider).toBe("custom");
    expect(model.baseUrl).toBe("http://ollama.example.test/v1");
    expect(model.contextWindow).toBe(128000);
    expect(model.input).toEqual(["text"]);
    const resolved = resolveChatModel("custom/qwen", {
      custom: { baseUrl: "http://ollama.example.test/v1", modelId: "ignored" },
    });
    expect(resolved.id).toBe("qwen");
    expect(() => resolveChatModel("custom/qwen")).toThrow(/未配置地址/);
  });

  it("uses Bailian compatibility only for ordinary compatible-mode endpoints", () => {
    expect(isBailianCompatibleBaseUrl("https://demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/")).toBe(true);
    expect(isBailianCompatibleBaseUrl("https://dashscope.aliyuncs.com/compatible-mode/v1")).toBe(true);
    expect(isBailianCompatibleBaseUrl("https://coding.dashscope.aliyuncs.com/v1")).toBe(false);
    expect(isBailianCompatibleBaseUrl("https://example.test/compatible-mode/v1")).toBe(false);

    const model = buildCustomModel({
      baseUrl: "https://demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
      modelId: "qwen-plus",
    });
    expect(model.compat).toMatchObject({
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: true,
      maxTokensField: "max_tokens",
    });
    expect(buildCustomModel({ baseUrl: "https://example.test/v1", modelId: "qwen-plus" }).compat).toBeUndefined();
  });

  it("adapts Bailian model reasoning metadata to pi thinking levels", () => {
    const model = buildCustomModel({
      baseUrl: "https://demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
      modelId: "qwen3.5-plus",
      modelInfo: {
        id: "qwen3.5-plus",
        name: "通义千问 3.5 Plus",
        reasoning: true,
        contextWindow: 131_072,
        maxTokens: 16_384,
      },
    });

    expect(model).toMatchObject({
      reasoning: true,
      contextWindow: 131_072,
      maxTokens: 16_384,
      compat: { supportsReasoningEffort: true, thinkingFormat: "qwen", maxTokensField: "max_tokens" },
      thinkingLevelMap: { low: "low", medium: "medium", high: "high", max: "max" },
    });
  });

  it("overrides pi's built-in Bailian provider without losing catalog models", () => {
    const catalogModel = getBuiltinModels(BAILIAN_PROVIDER_ID)[0];
    expect(catalogModel).toBeDefined();
    if (catalogModel === undefined) return;
    const endpoint = {
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      modelId: catalogModel.id,
    };
    const resolved = resolveChatModel(`${BAILIAN_PROVIDER_ID}/${catalogModel.id}`, { bailian: endpoint });
    expect(resolved).toMatchObject({
      id: catalogModel.id,
      provider: BAILIAN_PROVIDER_ID,
      baseUrl: endpoint.baseUrl,
      contextWindow: catalogModel.contextWindow,
    });
    expect(listChatModels({ readyProviders: [BAILIAN_PROVIDER_ID], bailian: endpoint })).toContainEqual(
      expect.objectContaining({ id: `${BAILIAN_PROVIDER_ID}/${catalogModel.id}`, provider: BAILIAN_PROVIDER_ID }),
    );
  });
});

describe("createPiBotSession", () => {
  it.skipIf(hasKey)("wires a pi session that refuses to run without an API key", async () => {
    session = await createPiBotSession({ botId: "main", dataDir });
    expect(session.botId).toBe("main");
    expect(session.isRunning).toBe(false);
    expect(sessionFilePath(dataDir, "main")).toContain(join("sessions", "main.jsonl"));
    await expect(session.prompt("你好")).rejects.toThrow("未配置模型 API 密钥，请到「设置 → 模型与密钥」填写。");
    expect(session.isRunning).toBe(false);
  });

  it("warms prompt caches only during runs unless the bot's pi settings choose otherwise", async () => {
    session = await createPiBotSession({ botId: "main", dataDir });
    const settingsPath = join(dataDir, "agent", "settings.json");
    expect(JSON.parse(await readFile(settingsPath, "utf8"))).toMatchObject({ cacheWarming: "streaming" });
    await session.dispose();

    await writeFile(settingsPath, JSON.stringify({ cacheWarming: "idle" }));
    session = await createPiBotSession({ botId: "main", dataDir });
    expect(JSON.parse(await readFile(settingsPath, "utf8"))).toMatchObject({ cacheWarming: "idle" });
  });

  it("exposes a system prompt and a disposable session", async () => {
    session = await createPiBotSession({ botId: "main", dataDir, systemPrompt: DEFAULT_SYSTEM_PROMPT });
    const events: unknown[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));
    unsubscribe();
    // pi creates the sessions dir eagerly; the JSONL appears on the first reply.
    const entries = await readdir(join(dataDir, "sessions"));
    expect(Array.isArray(entries)).toBe(true);
    await session.dispose();
    await session.dispose();
    session = undefined;
  });
});
