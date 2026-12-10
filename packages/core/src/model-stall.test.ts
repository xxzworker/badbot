import { createAssistantMessageEventStream, fauxAssistantMessage, normalizeContext, isRetryableAssistantError, type AssistantMessage, type AssistantMessageEvent } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyModelFailure, shouldFallback } from "./failure.js";
import { MODEL_FIRST_EVENT_MS, MODEL_STALL_CUT_ERROR, MODEL_STALL_ERROR, MODEL_STALL_MS, withStallWatchdog } from "./model-stall.js";

type StreamFn = Parameters<typeof withStallWatchdog>[0];
type Stream = ReturnType<typeof createAssistantMessageEventStream>;

const model = { id: "m", api: "faux", provider: "fake" } as unknown as Parameters<StreamFn>[0];
const context = normalizeContext({ messages: [] });
const partial: AssistantMessage = fauxAssistantMessage("");

function delta(text: string): AssistantMessageEvent {
  return { type: "text_delta", contentIndex: 0, delta: text, partial };
}

/** Each call returns the next scripted stream; tests push events into it by hand. */
function fakeInner(): { fn: StreamFn; streams: Stream[]; signals: Array<AbortSignal | undefined> } {
  const streams: Stream[] = [];
  const signals: Array<AbortSignal | undefined> = [];
  const fn: StreamFn = (_model, _context, options) => {
    const stream = createAssistantMessageEventStream();
    streams.push(stream);
    signals.push(options?.signal);
    return stream;
  };
  return { fn, streams, signals };
}

async function collect(stream: AsyncIterable<AssistantMessageEvent>, into: AssistantMessageEvent[]): Promise<void> {
  for await (const event of stream) into.push(event);
}

describe("withStallWatchdog", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("retries once, invisibly, when the request hangs before any content", async () => {
    const inner = fakeInner();
    const out = await withStallWatchdog(inner.fn)(model, context);
    const events: AssistantMessageEvent[] = [];
    const done = collect(out, events);
    inner.streams[0]?.push({ type: "start", partial });
    await vi.advanceTimersByTimeAsync(MODEL_FIRST_EVENT_MS);
    expect(inner.signals[0]?.aborted).toBe(true);
    expect(inner.streams).toHaveLength(2);
    const second = inner.streams[1];
    second?.push({ type: "start", partial });
    second?.push(delta("hi"));
    second?.push({ type: "done", reason: "stop", message: fauxAssistantMessage("hi") });
    await done;
    expect(events.map((event) => event.type)).toEqual(["start", "text_delta", "done"]);
  });

  it("ends with a stall error after the retry also hangs", async () => {
    const inner = fakeInner();
    const out = await withStallWatchdog(inner.fn)(model, context);
    const events: AssistantMessageEvent[] = [];
    const done = collect(out, events);
    await vi.advanceTimersByTimeAsync(MODEL_FIRST_EVENT_MS * 2);
    await done;
    expect(inner.streams).toHaveLength(2);
    const result = await out.result();
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toBe(MODEL_STALL_ERROR);
  });

  it("ends a request that goes silent mid-stream without retrying it", async () => {
    const inner = fakeInner();
    const out = await withStallWatchdog(inner.fn)(model, context);
    const events: AssistantMessageEvent[] = [];
    const done = collect(out, events);
    inner.streams[0]?.push({ type: "start", partial });
    inner.streams[0]?.push({ type: "thinking_delta", contentIndex: 0, delta: "…", partial });
    await vi.advanceTimersByTimeAsync(MODEL_STALL_MS - 1);
    expect(events.at(-1)?.type).toBe("thinking_delta");
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(inner.streams).toHaveLength(1);
    expect(events.map((event) => event.type)).toEqual(["start", "thinking_delta", "error"]);
    expect((await out.result()).errorMessage).toBe(MODEL_STALL_ERROR);
  });

  it("says the reply was cut off when it stalled after text had streamed", async () => {
    const inner = fakeInner();
    const out = await withStallWatchdog(inner.fn)(model, context);
    const events: AssistantMessageEvent[] = [];
    const done = collect(out, events);
    inner.streams[0]?.push({ type: "start", partial });
    inner.streams[0]?.push(delta("我先查一下"));
    await vi.advanceTimersByTimeAsync(MODEL_STALL_MS);
    await done;
    expect(events.map((event) => event.type)).toEqual(["start", "text_delta", "error"]);
    const failure = classifyModelFailure(undefined, await out.result());
    expect(failure.message).toContain("说到一半");
    expect(failure.message).not.toContain("一直没有响应");
  });

  it("keeps waiting while events keep coming", async () => {
    const inner = fakeInner();
    const out = await withStallWatchdog(inner.fn)(model, context);
    const done = collect(out, []);
    const stream = inner.streams[0];
    stream?.push({ type: "start", partial });
    for (let step = 0; step < 10; step += 1) {
      await vi.advanceTimersByTimeAsync(MODEL_STALL_MS - 1_000);
      stream?.push(delta("."));
    }
    stream?.push({ type: "done", reason: "stop", message: fauxAssistantMessage("..........") });
    await done;
    expect(inner.streams).toHaveLength(1);
    expect((await out.result()).stopReason).toBe("stop");
  });

  it.each([false, true])("settles an owner stop immediately when the provider ignores abort (content=%s)", async (content) => {
    const inner = fakeInner();
    const controller = new AbortController();
    const out = await withStallWatchdog(inner.fn)(model, context, { signal: controller.signal });
    const done = collect(out, []);
    if (content) inner.streams[0]?.push(delta("半句回复"));
    await vi.advanceTimersByTimeAsync(0);
    let settled = false;
    void out.result().then(() => { settled = true; });
    controller.abort();
    expect(inner.signals[0]?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    await done;
    expect(inner.streams).toHaveLength(1);
    expect((await out.result()).stopReason).toBe("aborted");
    expect((await out.result()).errorMessage).toBe("This operation was aborted");
  });
});

describe("stall failure", () => {
  it("is a fallback-worthy network failure that pi does not retry again", () => {
    const message = fauxAssistantMessage("", { stopReason: "error", errorMessage: MODEL_STALL_ERROR });
    const failure = classifyModelFailure(undefined, message);
    expect(failure.category).toBe("network");
    expect(failure.message).toContain("没有响应");
    expect(shouldFallback(failure)).toBe(true);
    expect(isRetryableAssistantError(message)).toBe(false);
  });

  it("tells the owner how to continue after a cut-off reply", () => {
    const message = fauxAssistantMessage("", { stopReason: "error", errorMessage: MODEL_STALL_CUT_ERROR });
    const failure = classifyModelFailure(undefined, message);
    expect(failure.category).toBe("network");
    expect(failure.message).toContain("继续");
    expect(failure.message).toMatch(/[\u4e00-\u9fff]/);
  });
});
