import { describe, expect, it } from "vitest";
import { createRuntimeContextExtension } from "./runtime-context.js";

type Handler = (
  event: unknown,
  context: { sessionManager: { buildContextEntries: () => readonly unknown[] } },
) => unknown;

describe("runtime context extension", () => {
  it("sends a changed capability note once", () => {
    let content = "已开启：联网、记忆";
    const ext = createRuntimeContextExtension(() => content);
    if (typeof ext === "function") throw new Error("expected a named extension");
    let handler: Handler | undefined;
    ext.factory({
      on: (_event: string, callback: Handler) => {
        handler = callback;
      },
    } as never);
    const entries: unknown[] = [];
    const context = { sessionManager: { buildContextEntries: () => entries } };
    const first = handler?.({}, context) as { message?: { content?: string; display?: boolean } };
    expect(first.message).toEqual({ customType: "runtime_context", content, display: false });
    entries.push({ type: "custom_message", customType: "runtime_context", content });
    expect(handler?.({}, context)).toBeUndefined();
    content = "已开启：联网、记忆、连接器";
    const changed = handler?.({}, context) as { message?: { content?: string } };
    expect(changed.message?.content).toBe(content);
  });
});
