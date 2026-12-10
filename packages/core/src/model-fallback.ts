import type { ImageContent } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { BotId, ServerEvent } from "@pibot/protocol";
import { classifyModelFailure, shouldFallback, type ModelFailure } from "./failure.js";
import { MODEL_STALL_ERROR } from "./model-stall.js";
import { failureError, isAbortError, userAbortError } from "./session-events.js";
import type { PiSessionLike } from "./session-runtime.js";

/** After the primary failed and the fallback answered, later turns skip the primary this long. */
export const PRIMARY_COOLDOWN_MS = 10 * 60_000;
/** Short fixed pause before retrying a transient primary blip when a fallback is set. */
export const PRIMARY_RETRY_DELAY_MS = 2_000;

export interface ModelFallbackDeps {
  botId: BotId;
  initialModel: string | undefined;
  fallbackModel: string | null | undefined;
  session: Pick<PiSessionLike, "prompt" | "autoRetryEnabled" | "setAutoRetryEnabled">;
  setModel?: (modelId: string) => Promise<void>;
  beforePrompt?: () => void;
  now: () => number;
  emit: (events: ServerEvent[]) => void;
  abortRequested: () => boolean;
  disposed: () => boolean;
  retryDelayMs?: number;
}

export interface ModelFallback {
  handleEvent(event: AgentSessionEvent): void;
  clearFailure(): void;
  failure(): ModelFailure | undefined;
  switchModel(modelId: string): Promise<void>;
  resetCooldown(): void;
  cancelPendingRetry(): void;
  promptWithFallback(text: string, images?: ImageContent[], beforeAttempt?: () => void): Promise<void>;
}

function isTransientPrimaryFailure(failure: ModelFailure): boolean {
  return (
    failure.retryable &&
    (failure.category === "network" || failure.category === "server" || failure.category === "rate_limit") &&
    !failure.detail.includes(MODEL_STALL_ERROR)
  );
}

/**
 * Manages primary model attempts, transient retry delay, one-shot fallback switching,
 * primary cooldown tracking, and assistant failure capture.
 */
export function createModelFallback(deps: ModelFallbackDeps): ModelFallback {
  const { botId, session, now, emit, abortRequested, disposed } = deps;
  const retryDelayMs = deps.retryDelayMs ?? PRIMARY_RETRY_DELAY_MS;
  let currentModel = deps.initialModel;
  let primaryCooldownUntil = 0;
  let cancelRetryWait: (() => void) | undefined;
  let promptFailure: ModelFailure | undefined;
  let assistantTextStreamed = false;

  function resetPromptAttempt(): void {
    promptFailure = undefined;
    assistantTextStreamed = false;
  }

  function handleEvent(event: AgentSessionEvent): void {
    if (event.type === "message_update") {
      const update = event.assistantMessageEvent;
      if (update.type === "text_delta" && update.delta !== "") assistantTextStreamed = true;
      return;
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      if (event.message.stopReason === "error" && !abortRequested()) {
        promptFailure = classifyModelFailure(undefined, event.message);
      } else {
        promptFailure = undefined;
      }
    }
  }

  async function switchModel(modelId: string): Promise<void> {
    if (deps.setModel === undefined) return;
    await deps.setModel(modelId);
    currentModel = modelId;
  }

  async function runPromptAttempt(text: string, images?: ImageContent[]): Promise<ModelFailure | undefined> {
    resetPromptAttempt();
    const retryWasEnabled =
      deps.fallbackModel !== undefined && deps.fallbackModel !== null ? session.autoRetryEnabled : undefined;
    if (retryWasEnabled === true) session.setAutoRetryEnabled?.(false);
    try {
      if (abortRequested()) throw userAbortError();
      deps.beforePrompt?.();
      if (images !== undefined && images.length > 0) await session.prompt(text, { images });
      else await session.prompt(text);
    } catch (error) {
      if (abortRequested() || isAbortError(error)) {
        throw userAbortError(error instanceof Error ? error.message : undefined);
      }
      // The assistant message, when pi emitted one, carries the provider's own error.
      if (promptFailure === undefined || promptFailure.detail === "") promptFailure = classifyModelFailure(error);
    } finally {
      if (retryWasEnabled === true) session.setAutoRetryEnabled?.(true);
    }
    return abortRequested() ? undefined : promptFailure;
  }

  function waitRetryDelay(): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        cancelRetryWait = undefined;
        resolve();
      }, retryDelayMs);
      cancelRetryWait = () => {
        clearTimeout(timer);
        cancelRetryWait = undefined;
        resolve();
      };
    });
  }

  /** Switch to the fallback model, run one attempt, update cooldown, and switch back to the primary. */
  async function promptOnFallback(
    fallbackModel: string,
    originalModel: string,
    originalFailure: ModelFailure | undefined,
    text: string,
    images?: ImageContent[],
    beforeAttempt?: () => void,
  ): Promise<void> {
    let switched = false;
    try {
      await switchModel(fallbackModel);
      switched = true;
      // Only the turn that actually switched says so; turns inside the cooldown stay quiet.
      if (originalFailure !== undefined) {
        emit([{ type: "model.fallback", botId, from: originalModel, to: fallbackModel, reason: originalFailure.message, at: now() }]);
      }
      beforeAttempt?.();
      const fallbackFailure = await runPromptAttempt(text, images);
      if (fallbackFailure !== undefined) {
        primaryCooldownUntil = 0; // neither answered: the next turn tries the primary again
        throw failureError(originalFailure ?? fallbackFailure);
      }
      // A moderation block is about this content, not the primary's health.
      if (originalFailure !== undefined && originalFailure.category !== "content_filter") {
        primaryCooldownUntil = now() + PRIMARY_COOLDOWN_MS;
      }
    } catch (error) {
      if (abortRequested() || isAbortError(error)) {
        throw userAbortError(error instanceof Error ? error.message : undefined);
      }
      primaryCooldownUntil = 0;
      if (originalFailure === undefined) throw error;
      if (error instanceof Error && error.message === originalFailure.message) throw error;
      throw failureError(originalFailure);
    } finally {
      if (switched) {
        try {
          await switchModel(originalModel);
        } catch {
          // The primary may have become unavailable while the fallback ran.
          // Keep the fallback active rather than hiding the original result.
        }
      }
    }
  }

  async function promptWithFallback(
    text: string,
    images?: ImageContent[],
    beforeAttempt?: () => void,
  ): Promise<void> {
    const originalModel = currentModel;
    const fallbackModel = deps.fallbackModel?.trim() || undefined;
    if (fallbackModel === undefined || originalModel === undefined || fallbackModel === originalModel) {
      beforeAttempt?.();
      const failure = await runPromptAttempt(text, images);
      if (failure !== undefined) throw failureError(failure);
      return;
    }
    // The primary just failed and the fallback answered: skip the request that would fail (or hang) first.
    if (now() < primaryCooldownUntil) {
      await promptOnFallback(fallbackModel, originalModel, undefined, text, images, beforeAttempt);
      return;
    }
    beforeAttempt?.();
    let originalFailure = await runPromptAttempt(text, images);
    if (originalFailure === undefined) return;
    if (!assistantTextStreamed && isTransientPrimaryFailure(originalFailure)) {
      await waitRetryDelay();
      if (abortRequested()) throw userAbortError();
      if (disposed()) return;
      beforeAttempt?.();
      originalFailure = await runPromptAttempt(text, images);
      if (originalFailure === undefined) return;
    }
    if (assistantTextStreamed || !shouldFallback(originalFailure)) throw failureError(originalFailure);
    await promptOnFallback(fallbackModel, originalModel, originalFailure, text, images, beforeAttempt);
  }

  return {
    handleEvent,
    clearFailure: () => {
      promptFailure = undefined;
    },
    failure: () => promptFailure,
    switchModel,
    resetCooldown: () => {
      primaryCooldownUntil = 0;
    },
    cancelPendingRetry: () => {
      cancelRetryWait?.();
    },
    promptWithFallback,
  };
}
