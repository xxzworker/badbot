import { InMemoryCredentialStore, type Model } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { ModelRuntime, type CreateAgentSessionOptions } from "@earendil-works/pi-coding-agent";
import type { ChatProviderId, ModelOption, ProviderModelInfo } from "@pibot/protocol";
import { attachFakeProvider, fakeModel } from "./fake-provider.js";
import { chatProviderInfo, keyableProviderIds } from "./provider-catalog.js";
import { FAKE_BOT_MODEL } from "./store/constants.js";

export type ThinkingLevel = NonNullable<CreateAgentSessionOptions["thinkingLevel"]>;

/** Native pi provider handle, as accepted by ModelRuntime.registerNativeProvider. */
export type NativeProvider = Parameters<ModelRuntime["registerNativeProvider"]>[0];

/**
 * Default model: the owner's provider is opencode-go, whose catalog names the
 * general-chat model `deepseek-v4.1-flash` (DeepSeek V4.1 Flash). DeepSeek's own
 * catalog calls the same model `deepseek-flash`; bare ids from that catalog still
 * resolve, so a bot saved before this default moved keeps working. PIBOT_MODEL wins.
 */
export const DEFAULT_MODEL_ID = "deepseek-v4.1-flash";
export const DEFAULT_MODEL_PROVIDER = "opencode-go";
export const FAKE_MODEL_ID = FAKE_BOT_MODEL;
export const DEFAULT_CONTEXT_BUDGET_TOKENS = 128_000;
/** pi's built-in Alibaba Bailian / Qwen Token Plan provider id. */
export const BAILIAN_PROVIDER_ID = "qwen-token-plan-cn";

/**
 * Cap the window pi sees so auto-compaction (window minus reserve) fires at the budget. The context ring
 * reads the same window, so "full" means "about to compact".
 */
export function applyContextBudget<T extends Model<string>>(model: T, budgetTokens: number): T {
  if (!Number.isFinite(budgetTokens) || budgetTokens <= 0) return model;
  if (typeof model.contextWindow !== "number" || model.contextWindow <= budgetTokens) return model;
  return { ...model, contextWindow: budgetTokens };
}

/** OpenAI-compatible /v1/chat/completions slot ("custom"). */
export interface CustomEndpoint {
  baseUrl: string;
  modelId: string;
  supportsImages?: boolean;
  modelInfo?: ProviderModelInfo;
}

/** Ordinary Alibaba Bailian OpenAI-compatible endpoints, not Coding Plan endpoints. */
export function isBailianCompatibleBaseUrl(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    const host = url.hostname.toLowerCase();
    const path = url.pathname.replace(/\/+$/, "");
    const isAlibabaHost =
      host === "dashscope.aliyuncs.com" ||
      host.endsWith(".dashscope.aliyuncs.com") ||
      host === "maas.aliyuncs.com" ||
      host.endsWith(".maas.aliyuncs.com");
    return isAlibabaHost && path === "/compatible-mode/v1";
  } catch {
    return false;
  }
}

export interface ListChatModelsOptions {
  /** When omitted, only DeepSeek is listed (back-compat). */
  readyProviders?: readonly ChatProviderId[];
  custom?: CustomEndpoint;
  /** Optional ordinary Bailian endpoint override for pi's built-in provider. */
  bailian?: CustomEndpoint;
  includeFake?: boolean;
}

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Strip a `provider/` prefix so `deepseek/deepseek-flash` resolves in the catalog. */
export function stripModelProviderPrefix(modelId: string): string {
  const slash = modelId.indexOf("/");
  return slash === -1 ? modelId : modelId.slice(slash + 1);
}

export function parseModelRef(modelId: string): { provider: string; id: string } {
  const slash = modelId.indexOf("/");
  if (slash <= 0) return { provider: DEFAULT_MODEL_PROVIDER, id: modelId };
  return { provider: modelId.slice(0, slash), id: modelId.slice(slash + 1) };
}

function catalogModels(provider: string): Model<string>[] {
  try {
    return [...getBuiltinModels(provider as "deepseek")];
  } catch {
    return [];
  }
}

function toModelOption(provider: ChatProviderId, model: Model<string>): ModelOption {
  return {
    id: `${provider}/${model.id}`,
    name: model.name,
    provider,
    providerName: chatProviderInfo(provider)?.name ?? provider,
    supportsImages: model.input.includes("image"),
    ...(model.reasoning ? { reasoning: true } : {}),
    ...(typeof model.contextWindow === "number" ? { contextWindow: model.contextWindow } : {}),
    ...(model.cost.input > 0 || model.cost.output > 0 ? { cost: { input: model.cost.input, output: model.cost.output } } : {}),
  };
}

export function buildCustomModel(endpoint: CustomEndpoint, providerId = "custom"): Model<"openai-completions"> {
  const modelId = endpoint.modelId.trim() === "" ? "default" : endpoint.modelId.trim();
  const baseUrl = endpoint.baseUrl.replace(/\/$/, "");
  const bailian = isBailianCompatibleBaseUrl(baseUrl);
  const reasoning = endpoint.modelInfo?.reasoning ?? (bailian && /(?:thinking|reasoning|qwq|deepseek-r1|qwen3(?:\.\d+)?-(?:max|plus|flash)|deepseek-v4)/i.test(modelId));
  const alwaysReasoning = /(?:-thinking(?:-|$)|deepseek-r1)/i.test(modelId);
  return {
    id: modelId,
    name: modelId,
    api: "openai-completions",
    provider: providerId,
    baseUrl,
    ...(isBailianCompatibleBaseUrl(baseUrl)
      ? {
          compat: {
            supportsStore: false,
            supportsDeveloperRole: false,
            supportsReasoningEffort: true,
            thinkingFormat: "qwen" as const,
            maxTokensField: "max_tokens" as const,
          },
        }
      : {}),
    reasoning,
    input: endpoint.supportsImages === true ? ["text", "image"] : ["text"],
    cost: ZERO_COST,
    contextWindow: endpoint.modelInfo?.contextWindow ?? 128_000,
    maxTokens: endpoint.modelInfo?.maxTokens ?? 8192,
    ...(reasoning
      ? {
          thinkingLevelMap: {
            ...(alwaysReasoning ? { off: null } : {}),
            low: "low",
            medium: "medium",
            high: "high",
            max: "max",
          },
        }
      : {}),
  };
}

function buildBailianModel(endpoint: CustomEndpoint): Model<string> {
  const modelId = stripModelProviderPrefix(endpoint.modelId.trim());
  const catalogModel = catalogModels(BAILIAN_PROVIDER_ID).find((model) => model.id === modelId);
  if (catalogModel !== undefined && endpoint.modelInfo === undefined) {
    const baseUrl = endpoint.baseUrl.replace(/\/$/, "");
    return {
      ...catalogModel,
      baseUrl,
    };
  }
  return buildCustomModel({ ...endpoint, modelId }, BAILIAN_PROVIDER_ID);
}

/**
 * The "custom" slot is not one of pi-ai's built-in providers: pi's ModelRuntime
 * rejects a turn for an unregistered provider ("No API key found for custom")
 * before any HTTP request. Register it as an OpenAI-compatible provider so the
 * runtime key and the model's baseUrl take effect.
 */
export function registerCustomProvider(runtime: ModelRuntime, endpoint: CustomEndpoint, providerId = "custom"): void {
  const model = buildCustomModel(endpoint, providerId);
  runtime.registerProvider(providerId, {
    name: providerId === BAILIAN_PROVIDER_ID ? "Alibaba Bailian" : "Custom (OpenAI-compatible)",
    baseUrl: model.baseUrl,
    api: "openai-completions",
    models: [
      {
        id: model.id,
        name: model.name,
        api: "openai-completions",
        reasoning: model.reasoning,
        input: [...model.input],
        cost: model.cost,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        ...(model.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: model.thinkingLevelMap }),
        ...(model.compat !== undefined ? { compat: model.compat } : {}),
      },
    ],
  });
}

/** Build an isolated in-memory pi ModelRuntime wired with pibot's providers and runtime keys. */
export async function createModelRuntime(options: {
  custom?: CustomEndpoint;
  bailian?: CustomEndpoint;
  getApiKey?: (providerId: string) => string | undefined;
  /** Offline tests pass a faux provider here; production leaves it empty. */
  nativeProviders?: readonly NativeProvider[];
} = {}): Promise<ModelRuntime> {
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  attachFakeProvider(modelRuntime);
  for (const provider of options.nativeProviders ?? []) {
    modelRuntime.registerNativeProvider(provider);
  }
  if (options.custom !== undefined && options.custom.baseUrl.trim() !== "") {
    registerCustomProvider(modelRuntime, options.custom);
  }
  if (options.bailian !== undefined && options.bailian.baseUrl.trim() !== "") {
    registerCustomProvider(modelRuntime, options.bailian, BAILIAN_PROVIDER_ID);
  }
  if (options.getApiKey !== undefined) {
    // Every provider pi ships, so a key for a provider pibot has not curated yet still applies.
    for (const providerId of keyableProviderIds()) {
      const key = options.getApiKey(providerId);
      if (key !== undefined && key !== "") {
        await modelRuntime.setRuntimeApiKey(providerId, key);
      }
    }
  }
  return modelRuntime;
}

/** Chat models the HTTP `/models` endpoint can offer. */
export function listChatModels(options?: ListChatModelsOptions): ModelOption[] {
  const result: ModelOption[] = [];
  const ready = options?.readyProviders ?? (["deepseek"] as const);
  for (const provider of ready) {
    if (provider === "custom") continue;
    if (provider === BAILIAN_PROVIDER_ID && options?.bailian !== undefined && options.bailian.modelId.trim() !== "") {
      result.push(toModelOption(provider, buildBailianModel(options.bailian)));
      continue;
    }
    for (const model of catalogModels(provider)) {
      result.push(toModelOption(provider, model));
    }
  }
  if (ready.includes("custom") && options?.custom !== undefined && options.custom.modelId.trim() !== "") {
    result.push(toModelOption("custom", buildCustomModel(options.custom)));
  }
  if (options?.includeFake !== false) {
    for (const modelId of ["echo", "fallback"] as const) {
      const model = fakeModel(modelId);
      if (model === undefined) continue;
      result.push({
        id: `fake/${modelId}`,
        name: model.name,
        provider: "deepseek",
        providerName: "离线演示",
        supportsImages: model.input.includes("image"),
        ...(typeof model.contextWindow === "number" ? { contextWindow: model.contextWindow } : {}),
      });
    }
  }
  return result;
}

/** Resolve a model id against pi-ai's built-in DeepSeek catalog. */
export function resolveDeepSeekModel(modelId: string): Model<"openai-completions"> {
  const id = stripModelProviderPrefix(modelId);
  const models = getBuiltinModels("deepseek");
  const found = models.find((model) => model.id === id);
  if (!found) {
    const available = models.map((model) => model.id).join(", ");
    throw new Error(`Unknown DeepSeek model "${modelId}". Available: ${available}`);
  }
  // https://api-docs.deepseek.com/zh-cn/guides/thinking_mode : low/high/max, default high; the API itself maps
  // minimal->low and medium->high on both models, while pi's catalog leaves low/medium unsupported on Pro.
  return { ...found, thinkingLevelMap: { minimal: "low", low: "low", medium: "high", high: "high", max: "max" } };
}

/**
 * A bare id means the current default provider. Ids that only exist in DeepSeek's
 * catalog (`deepseek-flash`) still resolve there, so bots saved under the old
 * default keep running instead of failing with an unknown-model error.
 */
function resolveBareModel(modelId: string): Model<string> {
  const current = catalogModels(DEFAULT_MODEL_PROVIDER).find((model) => model.id === modelId);
  if (current !== undefined) return current;
  if (catalogModels("deepseek").some((model) => model.id === modelId)) {
    return resolveDeepSeekModel(modelId);
  }
  const available = catalogModels(DEFAULT_MODEL_PROVIDER).map((model) => model.id).join(", ");
  throw new Error(`Unknown model "${modelId}". Available: ${available}`);
}

export function resolveChatModel(modelId: string, options?: { custom?: CustomEndpoint; bailian?: CustomEndpoint }): Model<string> {
  const ref = parseModelRef(modelId);
  if (modelId === FAKE_MODEL_ID || ref.provider === "fake") {
    const model = fakeModel(ref.provider === "fake" ? ref.id : "echo");
    if (model !== undefined) return model;
    throw new Error("离线演示模型未启用，请设置 PIBOT_FAKE_MODEL=1");
  }
  if (ref.provider === "custom") {
    const endpoint = options?.custom;
    if (endpoint === undefined || endpoint.baseUrl.trim() === "") {
      throw new Error("自定义接口未配置地址");
    }
    return buildCustomModel({
      baseUrl: endpoint.baseUrl,
      modelId: ref.id !== "" ? ref.id : endpoint.modelId,
      ...(endpoint.supportsImages === true ? { supportsImages: true } : {}),
      ...(endpoint.modelInfo === undefined ? {} : { modelInfo: endpoint.modelInfo }),
    });
  }
  if (ref.provider === BAILIAN_PROVIDER_ID && options?.bailian !== undefined && options.bailian.baseUrl.trim() !== "") {
    return buildBailianModel({ ...options.bailian, modelId: ref.id });
  }
  if (ref.provider === "deepseek") {
    return resolveDeepSeekModel(modelId);
  }
  if (modelId.indexOf("/") === -1) {
    return resolveBareModel(modelId);
  }
  const found = catalogModels(ref.provider).find((model) => model.id === ref.id);
  if (found === undefined) {
    throw new Error(`未知模型 "${modelId}"`);
  }
  return found;
}

export function resolveModel(modelId: string, custom?: CustomEndpoint, bailian?: CustomEndpoint): Model<string> {
  return resolveChatModel(modelId, {
    ...(custom !== undefined ? { custom } : {}),
    ...(bailian !== undefined ? { bailian } : {}),
  });
}

export function modelIdFromEnv(): string {
  const fromEnv = process.env["PIBOT_MODEL"];
  return fromEnv !== undefined && fromEnv.trim() !== "" ? fromEnv.trim() : DEFAULT_MODEL_ID;
}
