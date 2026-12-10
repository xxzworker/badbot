import type { AgentToolResult } from "@earendil-works/pi-coding-agent";

export function textToolResult(
  text: string,
  extra?: Record<string, unknown>,
): AgentToolResult<{ text: string } & Record<string, unknown>> {
  return {
    content: [{ type: "text", text }],
    details: { text, ...extra },
  };
}
