import { BAILIAN_PROVIDER_ID, chatProviderInfo, probeChatProvider } from "@pibot/core";
import { describe, expect, it } from "vitest";
import {
  buildProviderTestRequest,
  chatBlocker,
  chatProviderIds,
  providerIds,
  providerIsReady,
  providerMeta,
  providerNotReadyMessage,
  providersNeedingMore,
} from "./providers.js";

describe("providerIsReady", () => {
  it("treats searxng as ready with only a baseUrl", () => {
    expect(providerIsReady("search", { engine: "searxng", baseUrl: "https://searx.example" })).toBe(true);
    expect(providerIsReady("search", { engine: "tavily" })).toBe(false);
    expect(providerIsReady("search", { engine: "tavily", apiKey: "tvly" })).toBe(true);
    expect(providerIsReady("custom", { baseUrl: "http://127.0.0.1:11434/v1" })).toBe(true);
    expect(providerIsReady("custom", {})).toBe(false);
    expect(providerIsReady("image", { baseUrl: "https://api.openai.com/v1" })).toBe(false);
    expect(providerIsReady("image", { baseUrl: "https://api.openai.com/v1", apiKey: "sk" })).toBe(true);
    expect(providerIsReady("transcribe", {})).toBe(false);
    expect(providerIsReady("transcribe", { baseUrl: "http://127.0.0.1:8000/v1" })).toBe(true);
    expect(providerIsReady("deepseek", {})).toBe(false);
    expect(providerIsReady("deepseek", { apiKey: "sk" })).toBe(true);
    expect(providerIsReady(BAILIAN_PROVIDER_ID, { apiKey: "sk" })).toBe(true);
  });
});

describe("buildProviderTestRequest", () => {
  it("builds a tiny request per slot and Chinese preflight errors", () => {
    expect(buildProviderTestRequest("search", {})).toEqual({
      ok: false,
      message: "请选择搜索引擎（Tavily、Brave 或 SearXNG）",
    });
    expect(buildProviderTestRequest("image", { apiKey: "sk" })).toEqual({
      ok: false,
      message: "未配置接口地址",
    });
    const tavily = buildProviderTestRequest("search", { engine: "tavily", apiKey: "tvly" });
    expect(tavily.ok).toBe(true);
    if (tavily.ok) {
      expect(tavily.request.method).toBe("POST");
      expect(tavily.request.url).toContain("tavily.com");
    }
    // Chat providers are checked through pi (core's probeChatProvider), not with URLs here.
    expect(buildProviderTestRequest("anthropic", { apiKey: "sk" })).toEqual({
      ok: false,
      message: "对话模型请用「测试」按钮检查",
    });
    expect(buildProviderTestRequest("transcribe", { baseUrl: "https://api.openai.com/v1/", apiKey: "sk" })).toEqual({
      ok: true,
      request: { url: "https://api.openai.com/v1/models", method: "GET", headers: { authorization: "Bearer sk" } },
    });
    expect(buildProviderTestRequest(BAILIAN_PROVIDER_ID, { baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", apiKey: "sk" })).toEqual({
      ok: true,
      request: {
        url: "https://dashscope.aliyuncs.com/api/v1/models?page_no=1&page_size=100",
        method: "GET",
        headers: { authorization: "Bearer sk" },
      },
    });
    expect(buildProviderTestRequest("custom", {
      baseUrl: "https://workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
      apiKey: "sk",
    })).toMatchObject({
      ok: true,
      request: {
        url: "https://workspace.cn-beijing.maas.aliyuncs.com/api/v1/models?page_no=1&page_size=100",
      },
    });
    expect(providerNotReadyMessage("openai")).toContain("OpenAI");
    expect(providerNotReadyMessage("transcribe")).toContain("语音转文字 未就绪");
  });
});

describe("derived chat catalogue", () => {
  it("offers pi's single-key providers, not the ones that need account values", () => {
    const ids = chatProviderIds();
    // A pi upgrade can add providers; these must never silently disappear from the picker.
    for (const required of ["deepseek", "openai", "anthropic", "google", "xai", "groq", "kimi-coding", "zai-coding-cn"]) {
      expect(ids).toContain(required);
    }
    expect(ids.length).toBeGreaterThanOrEqual(20);
    for (const excluded of Object.keys(providersNeedingMore())) {
      expect(ids).not.toContain(excluded);
    }
    for (const removed of ["qwen-token-plan", "qwen-token-plan-cn", "qwen-token-plan-individual"]) {
      expect(ids).not.toContain(removed);
    }
    // pibot's own OpenAI-compatible slot is configured separately and listed after the catalogue.
    expect(ids).not.toContain("custom");
    expect(providerIds().slice(-4)).toEqual(["custom", "image", "transcribe", "search"]);
  });

  it("gives every offered provider a name, key variables and models", () => {
    for (const id of chatProviderIds()) {
      const meta = providerMeta(id);
      expect(meta.kind).toBe("chat");
      expect(meta.name.length).toBeGreaterThan(0);
      expect(meta.envVars.length).toBeGreaterThan(0);
      expect(meta.group).toMatch(/domestic|international|gateway/);
      // A curated default must exist in pi's catalogue, or the bot would start on a dead model.
      expect(chatProviderInfo(id)?.models.length ?? 0).toBeGreaterThan(0);
      if (meta.defaultModel !== undefined) {
        const ids = (chatProviderInfo(id)?.models ?? []).map((model) => model.id);
        expect(ids).toContain(`${id}/${meta.defaultModel}`);
      }
    }
  });

  it("keeps a key page for the providers people ask for first", () => {
    for (const id of ["deepseek", "openai", "anthropic", "google", "kimi-coding", "zai-coding-cn"]) {
      expect(providerMeta(id).keyUrl).toMatch(/^https:\/\//);
    }
  });

  it("refuses an unknown provider instead of guessing", async () => {
    await expect(probeChatProvider({ providerId: "nope", apiKey: "x" })).resolves.toEqual({
      ok: false,
      message: "没有这个模型服务商",
    });
  });
});

describe("chatBlocker", () => {
  const base = {
    botName: "管家",
    modelId: "opencode-go/deepseek-v4.1-flash",
    defaultModel: "opencode-go/deepseek-v4.1-flash",
    fallbackModel: null,
  };

  it("lets a bot chat when its provider, its fallback, or a fake model can answer", () => {
    expect(chatBlocker({ ...base, ready: (id) => id === "opencode-go" })).toBeUndefined();
    expect(chatBlocker({ ...base, fallbackModel: "deepseek/deepseek-chat", ready: (id) => id === "deepseek" })).toBeUndefined();
    expect(chatBlocker({ ...base, modelId: "fake/echo", ready: () => false })).toBeUndefined();
  });

  it("treats the OpenAI-compatible custom slot as a chat provider (Ollama, vLLM, LM Studio)", () => {
    expect(chatBlocker({ ...base, modelId: "custom/local-model", ready: (id) => id === "custom" })).toBeUndefined();
    expect(chatBlocker({ ...base, ready: (id) => id === "custom" })).toContain("把默认模型换成已填密钥的那家");
    expect(chatBlocker({ ...base, modelId: "custom/local-model", ready: () => false })).toBe(providerNotReadyMessage("custom"));
  });

  it("tells a newcomer with no key to add any provider, not the default's", () => {
    const message = chatBlocker({ ...base, ready: () => false });
    expect(message).toContain("还没有模型密钥");
    expect(message).not.toContain("OpenCode");
  });

  it("points at the default model when another provider already has a key", () => {
    const message = chatBlocker({ ...base, ready: (id) => id === "deepseek" });
    expect(message).toContain("管家用的是 OpenCode Go 的模型");
    expect(message).toContain("把默认模型换成已填密钥的那家");
  });

  it("points at the bot's own settings when it picked its own model", () => {
    const message = chatBlocker({ ...base, modelId: "anthropic/claude-x", ready: (id) => id === "deepseek" });
    expect(message).toContain("到「设置 → 助手」给它换一个已填密钥的模型");
    expect(chatBlocker({ ...base, modelId: "anthropic/claude-x", ready: () => false })).toBe(providerNotReadyMessage("anthropic"));
  });
});
