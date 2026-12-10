import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { BotCapabilities } from "@pibot/protocol";
import { createMemoryTools, type MemoryToolDeps } from "./memory-tool.js";
import { createReadNoteTool } from "./read-note-tool.js";
import { createRecallMemoryTool } from "./recall-memory-tool.js";

/** The parent chat can write memories, search them and read its notes' bodies. */
export function createParentMemoryTools(deps: MemoryToolDeps): ToolDefinition[] {
  return [...createMemoryTools(deps), ...createRecallMemoryTool(deps), ...createReadNoteTool(deps)];
}

/** Helper children (subagents, routine runs) only read memory; only the parent writes it. */
export function createChildMemoryTools(deps: MemoryToolDeps): ToolDefinition[] {
  return [...createRecallMemoryTool(deps), ...createReadNoteTool(deps)];
}

/**
 * capabilities.memory is all-or-nothing: off means the bot neither saves nor sees notes,
 * so the tools are not registered and the prompt snapshot is left out.
 */
export function memoryToolsFor(
  caps: Pick<BotCapabilities, "memory">,
  deps: MemoryToolDeps,
  audience: "parent" | "child",
): ToolDefinition[] {
  if (!caps.memory) return [];
  return audience === "parent" ? createParentMemoryTools(deps) : createChildMemoryTools(deps);
}

/** The memory section of the prompt, or nothing when the capability is off. */
export function memoryPromptSections(
  caps: Pick<BotCapabilities, "memory">,
  render: () => string,
): string[] {
  return caps.memory ? [render()] : [];
}
