import { useMemo } from "react";
import type { ChatState, SubagentItem } from "../types.js";

/** The helpers a bot is running now, oldest first; `role` keeps one role, an unknown one simply matches none. */
export function activeSubagents(subagents: ChatState["subagents"], botId: string | null | undefined, role?: string): SubagentItem[] {
  return Object.values(subagents)
    .filter((item) => item.botId === botId && (role === undefined || item.role === role))
    .sort((a, b) => a.at - b.at);
}

/**
 * The one place UI reads helper state from (state.subagents, fed by subagent.activity), so no view
 * subscribes to the socket itself.
 */
export function useSubagentActivity(subagents: ChatState["subagents"], botId: string | null | undefined, role?: string): SubagentItem[] {
  return useMemo(() => activeSubagents(subagents, botId, role), [subagents, botId, role]);
}
