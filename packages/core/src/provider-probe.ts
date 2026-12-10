/**
 * "Does this key work?" for a chat provider, answered through pi instead of per-provider HTTP
 * probes: pi already knows each provider's auth, base URL and wire API, so one tiny completion
 * covers every provider pibot offers, and keeps covering the ones pi adds later.
 */
import { InMemoryCredentialStore, type Context, type Model } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { buildCustomModel, registerCustomProvider } from "./models.js";
import { chatProviderInfo } from "./provider-catalog.js";

export interface ChatProbeInput {
  providerId: string;
  apiKey?: string;
  /** Model to try, as a bare model id or "<provider>/<model>"; the provider's first model otherwise. */
  modelId?: string;
  /** Required for the pibot-owned custom provider; other providers use pi's catalogue. */
  baseUrl?: string;
}

export interface ChatProbeResult {
  ok: boolean;
  /** Chinese, user-facing: "连接成功" or what failed */
  message: string;
  latencyMs?: number;
}

/** One-word request: enough to prove auth and endpoint, cheap enough to press on a whim. */
const PROBE_CONTEXT: Context = {
  messages: [{ role: "user", content: "hi", timestamp: 0 }],
};

function failureText(error: string | undefined): string {
  const text = error?.trim() ?? "";
  if (text === "") return "连接失败，没有收到回复";
  if (/401|403|invalid.*key|unauthor|authentication/i.test(text)) return `密钥无效或没有权限：${text}`;
  if (/404/i.test(text)) return `接口地址不对（HTTP 404）：${text}`;
  if (/429/i.test(text)) return `请求太频繁或额度用完（HTTP 429）：${text}`;
  return `连接失败：${text}`;
}

function pickModel(models: readonly Model<string>[], modelId: string | undefined): Model<string> | undefined {
  const wanted = modelId?.trim() ?? "";
  if (wanted === "") return models[0];
  const bare = wanted.includes("/") ? wanted.slice(wanted.indexOf("/") + 1) : wanted;
  return models.find((model) => model.id === bare) ?? models[0];
}

/**
 * Ask the provider one tiny question. Catalogue providers use pi's own model entries (API, base URL,
 * headers); the pibot-owned custom slot supplies its explicit base URL and exact model ID.
 */
export async function probeChatProvider(input: ChatProbeInput): Promise<ChatProbeResult> {
  const custom = input.providerId === "custom";
  const customBaseUrl = input.baseUrl?.trim() ?? "";
  const customModelId = input.modelId?.trim() ?? "";
  if (!custom && chatProviderInfo(input.providerId) === undefined) {
    return { ok: false, message: "没有这个模型服务商" };
  }
  if (custom && customBaseUrl === "") {
    return { ok: false, message: "未配置接口地址" };
  }
  if (custom && customModelId === "") {
    return { ok: false, message: "请先填写模型 ID，再测试聊天请求" };
  }
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const started = Date.now();
  try {
    const model = custom
      ? buildCustomModel({ baseUrl: customBaseUrl, modelId: customModelId })
      : pickModel(runtime.getModels(input.providerId), input.modelId);
    if (model === undefined) return { ok: false, message: "这个服务商没有可用的对话模型" };
    if (custom) registerCustomProvider(runtime, { baseUrl: model.baseUrl, modelId: model.id });
    if (input.apiKey !== undefined && input.apiKey !== "") {
      await runtime.setRuntimeApiKey(input.providerId, input.apiKey);
    }
    const reply = await runtime.completeSimple(model, PROBE_CONTEXT, {
      maxTokens: 16,
      cacheRetention: "none",
    });
    const latencyMs = Date.now() - started;
    if (reply.stopReason === "error" || reply.stopReason === "aborted") {
      return { ok: false, message: failureText(reply.errorMessage), latencyMs };
    }
    return { ok: true, message: "连接成功", latencyMs };
  } catch (error) {
    return {
      ok: false,
      message: failureText(error instanceof Error ? error.message : String(error)),
      latencyMs: Date.now() - started,
    };
  }
}
