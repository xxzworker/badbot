/**
 * Provider catalogue for the settings page.
 *
 * Chat providers are derived from pi (core's chatProviderInfos()): pi owns the model data, the
 * API-key environment variables and the wire APIs, so adding a provider is a pi upgrade, not a
 * pibot change. What stays here is the product layer on top of pi:
 *   - CHAT_CURATION: Chinese label, key page, default model and settings group
 *   - CHAT_NEEDS_MORE: providers whose models also need account-specific values, so "fill in one
 *     key" would be a lie; they are left out and point at the custom slot instead
 *   - the endpoint slots pibot owns itself (custom / image / search / transcribe)
 *
 * `chatBlocker` and the readiness rules below are the only places that decide whether a provider
 * can be used, so the settings page, the model list and the chat guard never disagree.
 */
import { BAILIAN_PROVIDER_ID, chatProviderInfo, chatProviderInfos, envVarNamesFor as envVarNamesForProvider } from "@pibot/core";
import {
  ENDPOINT_PROVIDER_IDS,
  type ChatProviderId,
  type EndpointProviderId,
  type ProviderGroup,
  type ProviderId,
  type ProviderKind,
  type ProviderView,
  type SearchEngine,
} from "@pibot/protocol";

export interface ProviderMeta {
  id: ProviderId;
  kind: ProviderKind;
  /** display name (Chinese where pibot has one) */
  name: string;
  /** settings section */
  group: ProviderGroup;
  /** environment variables checked before the stored key, first non-empty wins */
  envVars: readonly string[];
  /** where to get a key, shown as a "获取密钥" link */
  keyUrl?: string;
  /** model new bots get when this provider is the only one with a key */
  defaultModel?: string;
  needsBaseUrl?: boolean;
  /** a key is optional (local OpenAI-compatible endpoints, self-hosted whisper) */
  keyOptional?: boolean;
}

export { BAILIAN_PROVIDER_ID };

/** pibot's own slots; the only providers pibot configures through this file. */
const ENDPOINT_SLOTS: readonly Omit<ProviderMeta, "envVars">[] = [
  {
    id: "custom",
    kind: "chat",
    name: "自定义 (OpenAI 兼容)",
    group: "own",
    needsBaseUrl: true,
    keyOptional: true,
  },
  { id: "image", kind: "image", name: "生图服务", group: "own", needsBaseUrl: true },
  {
    id: "transcribe",
    kind: "transcribe",
    name: "语音转文字",
    group: "own",
    needsBaseUrl: true,
    keyOptional: true,
  },
  { id: "search", kind: "search", name: "联网搜索", group: "own" },
];

/**
 * Providers whose models need more than an API key: resource names, account ids, cloud
 * credentials or an OAuth login. Left out of the picker (the custom slot covers OpenAI-compatible
 * endpoints such as Azure); the text says why, for anyone looking for them.
 */
const CHAT_NEEDS_MORE: Readonly<Record<string, string>> = {
  "amazon-bedrock": "需要 AWS 凭证",
  "google-vertex": "需要 GCP 项目与区域",
  "openai-codex": "只能用 ChatGPT 订阅登录",
  azure: "还需要 Azure 资源地址",
  "cloudflare-ai-gateway": "还需要 Cloudflare 账号与网关 ID",
  "cloudflare-workers-ai": "还需要 Cloudflare 账号 ID",
};

interface ChatCuration {
  label: string;
  group: ProviderGroup;
  /** where to get a key; omitted when pibot has no verified page for it yet */
  keyUrl?: string;
  /** model that new bots get when this provider is the only one with a key */
  defaultModel?: string;
}

/**
 * The settings order is this object's order: providers people look for first, then the rest
 * alphabetically. A provider pi adds later needs no entry here — it is listed with pi's own
 * English name at the end of its group.
 */
const CHAT_CURATION: Readonly<Record<string, ChatCuration>> = {
  // 国内
  deepseek: { label: "DeepSeek", group: "domestic", keyUrl: "https://platform.deepseek.com/api_keys", defaultModel: "deepseek-flash" },
  "moonshotai-cn": { label: "Kimi (月之暗面)", group: "domestic", keyUrl: "https://platform.moonshot.cn/console/api-keys", defaultModel: "kimi-k2.6" },
  "moonshotai": { label: "Kimi (moonshot.ai)", group: "domestic", keyUrl: "https://platform.moonshot.ai/console/api-keys", defaultModel: "kimi-k2.6" },
  zai: { label: "智谱 GLM", group: "domestic", keyUrl: "https://z.ai/manage-apikey/apikey-list", defaultModel: "glm-4.7" },
  "zai-coding-cn": { label: "智谱 GLM 编码套餐", group: "domestic", keyUrl: "https://open.bigmodel.cn/usercenter/apikeys", defaultModel: "glm-5.3-flash" },
  "minimax-cn": { label: "MiniMax (国内)", group: "domestic", keyUrl: "https://platform.minimaxi.com/user-center/basic-information/interface-key", defaultModel: "MiniMax-M2.7" },
  "minimax": { label: "MiniMax (海外)", group: "domestic", keyUrl: "https://platform.minimax.io/user-center/basic-information/interface-key", defaultModel: "MiniMax-M2.7" },
  "kimi-coding": { label: "Kimi 编码套餐", group: "domestic", keyUrl: "https://platform.moonshot.cn/console/api-keys", defaultModel: "kimi-for-coding" },
  xiaomi: { label: "小米 MiMo", group: "domestic", keyUrl: "https://platform.xiaomimimo.com/console/api-keys", defaultModel: "mimo-v2.6-flash" },
  "xiaomi-token-plan-cn": { label: "小米 MiMo 套餐 (国内)", group: "domestic", keyUrl: "https://platform.xiaomimimo.com/console/api-keys", defaultModel: "mimo-v2.6-flash" },
  ant_ling_placeholder: { label: "", group: "domestic", keyUrl: "" },

  // 国外
  openai: { label: "OpenAI", group: "international", keyUrl: "https://platform.openai.com/api-keys", defaultModel: "gpt-4.1" },
  anthropic: { label: "Anthropic (Claude)", group: "international", keyUrl: "https://console.anthropic.com/settings/keys", defaultModel: "claude-haiku-4-5" },
  google: { label: "Google Gemini", group: "international", keyUrl: "https://aistudio.google.com/apikey", defaultModel: "gemini-2.5-flash" },
  xai: { label: "xAI (Grok)", group: "international", keyUrl: "https://console.x.ai", defaultModel: "grok-4.3" },

  // 聚合 / 订阅
  openrouter: { label: "OpenRouter", group: "gateway", keyUrl: "https://openrouter.ai/keys", defaultModel: "anthropic/claude-haiku-4.5" },
  "opencode-go": { label: "OpenCode Go", group: "gateway", keyUrl: "https://opencode.ai/auth", defaultModel: "claude-haiku-5-5" },
  opencode: { label: "OpenCode Zen", group: "gateway", keyUrl: "https://opencode.ai/auth", defaultModel: "claude-haiku-4-5" },
  "vercel-ai-gateway": { label: "Vercel AI Gateway", group: "gateway", keyUrl: "https://vercel.com/dashboard", defaultModel: "alibaba/qwen-3-14b" },
  "github-copilot": { label: "GitHub Copilot", group: "gateway", keyUrl: "https://github.com/settings/tokens" },
  radius: { label: "Radius", group: "gateway", defaultModel: "cheap" },

  // 其余 pi 目录里的供应商：中文名按习惯写，英文品牌沿用原名
  groq: { label: "Groq", group: "international", keyUrl: "https://console.groq.com/keys", defaultModel: "openai/gpt-oss-120b" },
  mistral: { label: "Mistral", group: "international", keyUrl: "https://console.mistral.ai/api-keys", defaultModel: "mistral-medium-latest" },
  cerebras: { label: "Cerebras", group: "international", keyUrl: "https://cloud.cerebras.ai", defaultModel: "gpt-oss-120b" },
  nvidia: { label: "NVIDIA NIM", group: "international", keyUrl: "https://build.nvidia.com", defaultModel: "nvidia/nemotron-3.5-lightning-30b-a3b" },
  together: { label: "Together AI", group: "international", keyUrl: "https://api.together.ai/settings/api-keys", defaultModel: "deepseek-ai/DeepSeek-V4.1-Flash" },
  fireworks: { label: "Fireworks", group: "international", keyUrl: "https://fireworks.ai/account/api-keys", defaultModel: "accounts/fireworks/models/deepseek-v4p1-flash" },
  baseten: { label: "Baseten", group: "international", keyUrl: "https://app.baseten.co/settings/api_keys", defaultModel: "deepseek-ai/DeepSeek-V4-Flash-0731" },
  huggingface: { label: "Hugging Face", group: "international", keyUrl: "https://huggingface.co/settings/tokens", defaultModel: "deepseek-ai/DeepSeek-V3" },
  meta: { label: "Meta", group: "international", defaultModel: "muse-spark-1.2" },
  "ant-ling": { label: "蚂蚁百灵", group: "domestic", defaultModel: "Ling-3.1-flash" },
  "xiaomi-token-plan-ams": { label: "小米 MiMo 套餐 (阿姆斯特丹)", group: "international", defaultModel: "mimo-v2.6-flash" },
  "xiaomi-token-plan-sgp": { label: "小米 MiMo 套餐 (新加坡)", group: "international", defaultModel: "mimo-v2.6-flash" },
};

function idOfSlot(id: EndpointProviderId): Omit<ProviderMeta, "envVars"> | undefined {
  return ENDPOINT_SLOTS.find((slot) => slot.id === id);
}

/** Environment variables a provider reads; pibot's own slots read none. */
export function envVarNamesFor(id: string): readonly string[] {
  return chatProviderInfo(id) === undefined ? [] : envVarNamesForProvider(id);
}

/** Every provider the settings page shows, in display order. */
export function providerIds(): ProviderId[] {
  return [...chatProviderIds(), ...ENDPOINT_SLOTS.map((slot) => slot.id)];
}

/** Chat providers that work from a single API key, in display order. */
export function chatProviderIds(): ChatProviderId[] {
  const derived = chatProviderInfos()
    .filter(
      (provider) =>
        provider.envVars.length > 0 &&
        CHAT_NEEDS_MORE[provider.id] === undefined &&
        provider.id !== "qwen-token-plan" &&
        provider.id !== "qwen-token-plan-cn" &&
        provider.id !== "qwen-token-plan-individual",
    )
    .map((provider) => provider.id);
  const curated = Object.keys(CHAT_CURATION).filter((id) => derived.includes(id));
  const rest = derived.filter((id) => !curated.includes(id)).sort();
  return [...curated, ...rest];
}

/** Providers left out because one key is not enough, with the reason (for docs and tests). */
export function providersNeedingMore(): Readonly<Record<string, string>> {
  return CHAT_NEEDS_MORE;
}

/** The display model id (bare, not "<provider>/<model>") new bots get for this provider. */
export function preferredModelOf(id: string): string | undefined {
  return CHAT_CURATION[id]?.defaultModel;
}

export function providerMeta(id: ProviderId): ProviderMeta {
  const slot = idOfSlot(id as EndpointProviderId);
  if (slot !== undefined) return { ...slot, envVars: [] };
  const info = chatProviderInfo(id);
  if (info === undefined) throw new Error(`unknown provider: ${id}`);
  const curation = CHAT_CURATION[id];
  return {
    id,
    kind: "chat",
    name: curation?.label ?? info.name,
    group: curation?.group ?? "international",
    envVars: info.envVars,
    ...(curation?.keyUrl !== undefined ? { keyUrl: curation.keyUrl } : {}),
    ...(curation?.defaultModel !== undefined ? { defaultModel: curation.defaultModel } : {}),
  };
}

export function isProviderId(value: string): value is ProviderId {
  return chatProviderInfo(value) !== undefined || idOfSlot(value as EndpointProviderId) !== undefined;
}

/** pi's catalogue plus pibot's own OpenAI-compatible "custom" slot, which chat models can use too. */
export function isChatProviderId(value: string): value is ChatProviderId {
  return value === "custom" || chatProviderInfo(value) !== undefined;
}

export interface ProviderReadyInput {
  apiKey?: string;
  baseUrl?: string;
  engine?: SearchEngine;
}

export function providerIsReady(id: ProviderId, input: ProviderReadyInput): boolean {
  const meta = providerMeta(id);
  const hasBaseUrl = input.baseUrl !== undefined && input.baseUrl.trim() !== "";
  if (meta.kind === "chat") {
    // The custom slot has optional auth, but it still needs an endpoint before it is usable.
    if (id === "custom") return hasBaseUrl;
    // A catalogue chat provider is usable as soon as one key exists; pi resolves its endpoint.
    return input.apiKey !== undefined;
  }
  if (id === "search") {
    if (input.engine !== "tavily" && input.engine !== "brave" && input.engine !== "searxng") return false;
    if (input.engine === "searxng") return hasBaseUrl;
    return input.apiKey !== undefined;
  }
  const keyOk = input.apiKey !== undefined || meta.keyOptional === true;
  return keyOk && hasBaseUrl;
}

export function providerNotReadyMessage(id: ProviderId): string {
  const meta = providerMeta(id);
  if (meta.needsBaseUrl === true || id === "search") {
    return `${meta.name} 未就绪，请到「设置 → 模型与密钥」填写密钥或接口地址。`;
  }
  return `${meta.name} 未配置 API 密钥，请到「设置 → 模型与密钥」填写。`;
}

/** Provider of a model id like "openai/gpt-x"; a bare id is the default provider's. */
function modelProvider(modelId: string): string {
  const slash = modelId.indexOf("/");
  return slash <= 0 ? "deepseek" : modelId.slice(0, slash);
}

/**
 * Why a bot cannot chat yet, worded as what to do next; undefined when it can (its model's
 * provider, or the fallback model's, is ready, or it runs an offline fake model).
 */
export function chatBlocker(input: {
  botName: string | undefined;
  modelId: string;
  /** The owner's default model; bots on it follow it when it changes. */
  defaultModel: string;
  fallbackModel: string | null;
  ready: (id: ChatProviderId) => boolean;
}): string | undefined {
  const runs = (modelId: string): boolean => {
    if (modelId.startsWith("fake/")) return true;
    const provider = modelProvider(modelId);
    return isChatProviderId(provider) && input.ready(provider);
  };
  if (runs(input.modelId) || (input.fallbackModel !== null && runs(input.fallbackModel))) return undefined;
  const provider = modelProvider(input.modelId);
  if (!isChatProviderId(provider)) return `未知模型供应商：${provider}`;
  const onDefault = input.modelId === input.defaultModel;
  // A key for another provider is already there (a newcomer filled in the one they have): the
  // fix is giving this bot one of those models, and for a bot on the default that is the same
  // page as the key.
  if ([...chatProviderIds(), "custom"].some((id) => id !== provider && input.ready(id))) {
    const missing = `${input.botName ?? "这个助手"}用的是 ${providerMeta(provider).name} 的模型，还没有它的密钥。`;
    return onDefault
      ? `${missing}在「设置 → 模型与密钥」把默认模型换成已填密钥的那家就能聊了。`
      : `${missing}到「设置 → 助手」给它换一个已填密钥的模型就能聊了。`;
  }
  // No key at all: a newcomer need not care which provider the default happens to be.
  if (onDefault) {
    return "还没有模型密钥。到「设置 → 模型与密钥」填一家的密钥（DeepSeek、OpenAI、Claude、Kimi 等都可以），再把默认模型换成它。";
  }
  return providerNotReadyMessage(provider);
}

export interface ProviderTestRequest {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
}

/**
 * One tiny request that checks an endpoint slot's key or address. Chat providers are checked
 * through pi instead (core's probeChatProvider), so no per-provider URLs live here.
 */
export function buildProviderTestRequest(
  id: ProviderId,
  input: ProviderReadyInput,
): { ok: true; request: ProviderTestRequest } | { ok: false; message: string } {
  const apiKey = input.apiKey;
  const baseUrl = input.baseUrl?.replace(/\/$/, "");
  const bearer = (key: string): Record<string, string> => ({ authorization: `Bearer ${key}` });

  if (id === "search") {
    const engine = input.engine;
    if (engine !== "tavily" && engine !== "brave" && engine !== "searxng") {
      return { ok: false, message: "请选择搜索引擎（Tavily、Brave 或 SearXNG）" };
    }
    if (engine === "searxng") {
      if (baseUrl === undefined || baseUrl === "") return { ok: false, message: "未配置接口地址" };
      return {
        ok: true,
        request: {
          url: `${baseUrl}/search?q=ping&format=json`,
          method: "GET",
          headers: { accept: "application/json" },
        },
      };
    }
    if (apiKey === undefined) return { ok: false, message: "未配置 API 密钥" };
    if (engine === "tavily") {
      return {
        ok: true,
        request: {
          url: "https://api.tavily.com/search",
          method: "POST",
          headers: { "content-type": "application/json", ...bearer(apiKey) },
          body: JSON.stringify({ api_key: apiKey, query: "ping", max_results: 1 }),
        },
      };
    }
    return {
      ok: true,
      request: {
        url: "https://api.search.brave.com/res/v1/web/search?q=ping&count=1",
        method: "GET",
        headers: { accept: "application/json", "X-Subscription-Token": apiKey },
      },
    };
  }

  if (id === "image" || id === "custom" || id === "transcribe" || id === BAILIAN_PROVIDER_ID) {
    if (baseUrl === undefined || baseUrl === "") return { ok: false, message: "未配置接口地址" };
    if (apiKey === undefined && (id === "image" || id === BAILIAN_PROVIDER_ID)) return { ok: false, message: "未配置 API 密钥" };
    return {
      ok: true,
      request: {
        url: id === "custom" || id === BAILIAN_PROVIDER_ID ? modelListUrl(baseUrl) : `${baseUrl}/models`,
        method: "GET",
        headers: apiKey !== undefined ? bearer(apiKey) : {},
      },
    };
  }

  return { ok: false, message: "对话模型请用「测试」按钮检查" };
}

/** Bailian chat uses `/compatible-mode/v1`, while its model catalogue uses native `/api/v1/models`. */
function modelListUrl(baseUrl: string): string {
  if (!isBailianServiceUrl(baseUrl)) return `${baseUrl}/models`;
  try {
    const url = new URL(baseUrl);
    url.pathname = url.pathname.replace(/\/(?:compatible-mode|api)\/v1\/?$/, "/api/v1");
    url.pathname = `${url.pathname.replace(/\/$/, "")}/models`;
    url.searchParams.set("page_no", "1");
    url.searchParams.set("page_size", "100");
    return url.toString();
  } catch {
    return `${baseUrl}/models`;
  }
}

export function isBailianServiceUrl(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    return url.hostname === "dashscope.aliyuncs.com" || url.hostname.endsWith(".dashscope.aliyuncs.com") || url.hostname.endsWith(".maas.aliyuncs.com");
  } catch {
    return false;
  }
}

export { ENDPOINT_PROVIDER_IDS };
