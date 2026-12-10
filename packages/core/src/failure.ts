import { MODEL_STALL_CUT_ERROR, MODEL_STALL_ERROR } from "./model-stall.js";
import { isContextOverflow, isRetryableAssistantError, type AssistantMessage } from "@earendil-works/pi-ai";

export type FailureCategory = "rate_limit" | "auth" | "parameter" | "network" | "server" | "context_overflow" | "content_filter" | "unknown";
export interface ModelFailure {
  category: FailureCategory;
  /** Transient: worth retrying or switching to the fallback model. */
  retryable: boolean;
  /** Chinese guidance shown instead of the provider's raw response. */
  message: string;
  /** The provider's raw text, for logs only. */
  detail: string;
}

// Transport failures pi's retry pattern does not list but that still deserve a fallback attempt.
const EXTRA_NETWORK = /ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|ENETUNREACH|UND_ERR|connection/i;
const ANY_5XX = /(?<![a-z0-9])5\d\d(?![a-z0-9])/i;
// Provider moderation blocks, each phrase verbatim from one provider (DeepSeek, DashScope, Zhipu, Moonshot,
// Volcengine Ark, OpenAI/Azure). Never a generic word like "policy" or "sensitive".
const CONTENT_FILTER = /content_filter|content exists risk|data_inspection_failed|datainspectionfailed|data may contain inappropriate content|considered high risk|sensitivecontentdetected|responsibleaipolicyviolation|finish_reason: sensitive|不安全或敏感内容/i;

/** Classify a provider failure without exposing the provider's response to the user. */
export function classifyModelFailure(error: unknown, assistant?: AssistantMessage): ModelFailure {
  const detail = assistant?.errorMessage ?? (error instanceof Error ? error.message : typeof error === "string" ? error : "");
  const fail = (category: FailureCategory, retryable: boolean, message: string): ModelFailure => ({
    category, retryable, message, detail,
  });
  // Pi's classifiers take an assistant message, which can carry provider-specific overflow information.
  const message: AssistantMessage = assistant ?? {
    role: "assistant", content: [], api: "openai-completions", provider: "", model: "",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "error", errorMessage: detail, timestamp: 0,
  };
  if (detail.includes(MODEL_STALL_CUT_ERROR)) {
    return fail("network", true, "回复说到一半模型就没响应了，前面那段可能没说完。回复「继续」我接着说；一直这样的话，到「设置 → 模型与密钥」换个模型或配置备用模型。");
  }
  if (detail.includes(MODEL_STALL_ERROR)) {
    return fail("network", true, "模型一直没有响应，已停止等待。请稍后重试；一直这样的话，到「设置 → 模型与密钥」换个模型或配置备用模型。");
  }
  if (isContextOverflow(message)) {
    return fail("context_overflow", false, "对话内容超过模型的上下文限制，请压缩对话或开启新对话后再试。");
  }
  if (CONTENT_FILTER.test(detail)) {
    return fail("content_filter", false, "这一轮被模型服务商的内容审核拦下了，模型之后不会再看到它。换个说法再试，或到「设置 → 模型与密钥」换个模型。");
  }
  const piRetryable = isRetryableAssistantError(message);
  // Pi decides retryability but does not tell these causes apart for user guidance.
  if (/(?:^|\W)402(?:\W|$)|insufficient_quota|insufficient.?balance|quota exceeded|billing|out of budget|usage.limit|available balance/i.test(detail)) {
    return fail("rate_limit", piRetryable, "模型额度或账单受限，请检查供应商的额度和账单。");
  }
  if (/no api[ _-]?key/i.test(detail)) {
    return fail("auth", false, "未配置模型 API 密钥，请到「设置 → 模型与密钥」填写。");
  }
  if (/(?:^|\W)(?:401|403)(?:\W|$)|unauthori[sz]ed|forbidden|auth(?:entication|orization)?|api[ _-]?key/i.test(detail)) {
    return fail("auth", false, "模型身份验证失败，请检查并更新模型密钥或访问权限。");
  }
  if (/(?:^|\W)429(?:\W|$)|rate.?limit|too many requests/i.test(detail)) {
    return fail("rate_limit", piRetryable, "模型请求过于频繁，请稍后重试并检查供应商额度。");
  }
  if (/(?:^|\W)(?:400|422)(?:\W|$)|invalid.?param|invalid.?request|malformed/i.test(detail)) {
    return fail("parameter", false, "模型请求参数有误，请检查模型配置后重试。");
  }
  // Pi groups transport and provider failures together; this only selects the wording.
  if (
    EXTRA_NETWORK.test(detail) ||
    (piRetryable &&
      /network|connect|fetch|getaddrinfo|enotfound|eai_again|socket|stream (?:was interrupted|disconnected|ended)|timed? out|timeout|terminated|websocket/i.test(detail))
  ) {
    return fail("network", true, "连接模型服务失败，请检查网络后重试。");
  }
  if (piRetryable || ANY_5XX.test(detail)) return fail("server", true, "模型服务暂时不可用，请稍后重试。");
  return fail("unknown", false, "模型请求失败，请检查模型配置或稍后重试。");
}

/** Fallback covers transient failures, and the account problems and moderation filters a second provider may not share. */
export function shouldFallback(failure: ModelFailure): boolean {
  return failure.retryable || failure.category === "auth" || failure.category === "rate_limit" || failure.category === "content_filter";
}
