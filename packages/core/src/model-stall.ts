import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEvent } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

/** pi's per-request model call; tool runs, approvals and ask_user happen outside it. */
type StreamFn = AgentSession["agent"]["streamFunction"];
type StreamModel = Parameters<StreamFn>[0];

/** Longest silence between two stream events of one model request. */
export const MODEL_STALL_MS = 90_000;
/** Longest wait for the first content event: connection, queueing and prefill come first. */
export const MODEL_FIRST_EVENT_MS = 180_000;
/**
 * Error text of a stalled request. failure.ts turns it into owner guidance. It avoids pi's
 * retry wording ("timeout" and the like) on purpose: the watchdog already retried once.
 */
export const MODEL_STALL_ERROR = "model stalled: no stream event";
/**
 * Error text when a reply that had already started streaming went silent: part of it reached the
 * owner, so failure.ts must not say "no response" for it.
 */
export const MODEL_STALL_CUT_ERROR = "model stalled: reply cut off";

function errorMessage(model: StreamModel, partial: AssistantMessage | undefined, text: string, aborted: boolean): AssistantMessage {
  return {
    ...(partial ?? {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: Date.now(),
    }),
    stopReason: aborted ? "aborted" : "error",
    errorMessage: text,
  };
}

/**
 * Wrap pi's stream function so a request that goes silent ends as an error instead of leaving the
 * bot thinking forever. A stall before any content is retried once, invisibly: the held "start"
 * event has not reached pi yet. A later stall ends the request; the runtime's failure path then
 * picks the fallback model or tells the owner.
 */
export function withStallWatchdog(inner: StreamFn): StreamFn {
  return (model, context, options) => {
    const out = createAssistantMessageEventStream();
    const outer = options?.signal;

    /** One request; "retry" when it stalled before any content reached pi. */
    async function attempt(lastTry: boolean): Promise<"done" | "retry"> {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let fire = (): void => undefined;
      const stalled = new Promise<"stalled">((resolve) => {
        fire = () => resolve("stalled");
      });
      const onAbort = (): void => {
        controller.abort(outer?.reason);
        // The provider may ignore its signal, so also release our own stream wait.
        fire();
      };
      if (outer?.aborted === true) onAbort();
      outer?.addEventListener("abort", onAbort, { once: true });
      const arm = (ms: number): void => {
        clearTimeout(timer);
        timer = setTimeout(fire, ms);
      };
      let held: AssistantMessageEvent | undefined;
      let partial: AssistantMessage | undefined;
      let content = false;
      /** Reply text already pushed to pi, so the owner sees part of it. */
      let spoken = false;
      arm(MODEL_FIRST_EVENT_MS);
      try {
        const request = Promise.resolve(inner(model, context, { ...options, signal: controller.signal }));
        const stream = await Promise.race([request, stalled]);
        if (stream !== "stalled") {
          const events = stream[Symbol.asyncIterator]();
          for (;;) {
            const next = await Promise.race([events.next(), stalled]);
            if (next === "stalled") break;
            if (next.done === true) {
              if (held !== undefined) out.push(held);
              out.end(await stream.result());
              return "done";
            }
            const event = next.value;
            if (event.type === "start") {
              held = event;
              partial = event.partial;
              continue;
            }
            if (held !== undefined) out.push(held);
            held = undefined;
            out.push(event);
            if (event.type === "done" || event.type === "error") return "done";
            if (event.type === "text_start" || event.type === "text_delta") spoken = true;
            content = true;
            partial = event.partial;
            arm(MODEL_STALL_MS);
          }
        }
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        const aborted = outer?.aborted === true;
        out.push({ type: "error", reason: aborted ? "aborted" : "error", error: errorMessage(model, partial, text, aborted) });
        return "done";
      } finally {
        clearTimeout(timer);
        outer?.removeEventListener("abort", onAbort);
      }
      // Stalled or stopped: release the request even when its provider ignores abort.
      controller.abort();
      const aborted = outer?.aborted === true;
      if (!content && !aborted && !lastTry) return "retry";
      if (held !== undefined) out.push(held);
      const text = aborted ? "This operation was aborted" : spoken ? MODEL_STALL_CUT_ERROR : MODEL_STALL_ERROR;
      out.push({ type: "error", reason: aborted ? "aborted" : "error", error: errorMessage(model, partial, text, aborted) });
      return "done";
    }

    void attempt(false).then((result) => (result === "retry" ? attempt(true) : result));
    return out;
  };
}
