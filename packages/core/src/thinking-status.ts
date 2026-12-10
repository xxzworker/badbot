import type { AssistantMessage, Context, Model, ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ThinkingSummarizer } from "./activity.js";

const SYSTEM_PROMPT =
  "把一段推理概括成状态栏的一句话：以「正在」开头，后面不超过10个字，只用汉字或字母，不要标点，不要解释。";

export interface ThinkingStatusDeps {
  completeSimple(model: Model<string>, context: Context, options?: ModelsSimpleStreamOptions): Promise<AssistantMessage>;
  /** The bot's model at call time, so a model switch is followed. */
  model(): Model<string> | undefined;
  /** Background spend: turns 0, like compaction summaries. */
  onUsage?: (message: AssistantMessage) => void;
}

/**
 * The status line summary. No separate small-task model exists, so it reuses the bot's own model
 * with reasoning off and no cache write; the request stays out of the session and its prompt cache.
 */
export function createThinkingSummarizer(deps: ThinkingStatusDeps): ThinkingSummarizer {
  return async (reasoning, signal) => {
    const model = deps.model();
    if (model === undefined) return undefined;
    const message = await deps.completeSimple(
      model,
      {
        systemPrompt: SYSTEM_PROMPT,
        messages: [{ role: "user", content: reasoning, timestamp: Date.now() }],
      },
      { signal, maxTokens: 64, cacheRetention: "none" },
    );
    deps.onUsage?.(message);
    if (message.stopReason === "error" || message.stopReason === "aborted") return undefined;
    return message.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("");
  };
}
