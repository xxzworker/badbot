import type { InlineExtension } from "@earendil-works/pi-coding-agent";

/** Hidden transcript entry used for short-lived runtime facts. */
export const RUNTIME_CONTEXT_CUSTOM_TYPE = "runtime_context";

export function lastNote(entries: readonly unknown[], customType: string): string | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (typeof entry !== "object" || entry === null) continue;
    if (!("type" in entry) || entry.type !== "custom_message") continue;
    if (!("customType" in entry) || entry.customType !== customType) continue;
    if ("content" in entry && typeof entry.content === "string") return entry.content;
  }
  return undefined;
}

/** Add a hidden note before a run only when its content differs from the session's last note. */
export function createRuntimeContextExtension(
  getContent: () => string,
  customType = RUNTIME_CONTEXT_CUSTOM_TYPE,
): InlineExtension {
  return {
    name: `pibot-${customType}`,
    hidden: true,
    factory: (pi) => {
      pi.on("before_agent_start", (_event, ctx) => {
        const content = getContent().trim();
        if (content === "") return undefined;
        if (lastNote(ctx.sessionManager.buildContextEntries(), customType) === content) return undefined;
        return { message: { customType, content, display: false } };
      });
    },
  };
}
