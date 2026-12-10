/**
 * Progress lines a helper reported while it worked, kept for its owner's step view.
 *
 * A foreground helper answers once and disappears, so its steps would otherwise only ever be the
 * last frame of `bot.activity`. They never enter the model's context: the tool result stays the
 * one-line conclusion. This registry only widens `ToolCallView.output`, which the chat renders when
 * the owner expands the step (debug mode expands it by default).
 *
 * Keyed by tool call id, so nothing here has to know the tool's name, and `take` deletes the entry.
 */

/** How many trailing steps are kept; a long helper can report hundreds. */
export const SUBAGENT_STEPS_MAX_LINES = 40;

/** Character cap for the step section, so the answer is never pushed out of the view. */
export const SUBAGENT_STEPS_MAX_CHARS = 1200;

/** One step is a progress label; a model paragraph stuffed into it is noise. */
const STEP_LINE_MAX_CHARS = 160;

/** Entries left behind by a tool that never reports an end. */
const MAX_TRACKED_TOOLS = 64;

const stepsByToolCall = new Map<string, string[]>();

/** Record one progress line for a running tool call. Blank lines are ignored. */
export function recordSubagentStep(toolCallId: string, text: string): void {
  if (toolCallId === "") return;
  const [first = ""] = text.split(/\r?\n/, 1);
  const line = first.trim();
  if (line === "") return;
  const clipped = line.length <= STEP_LINE_MAX_CHARS ? line : `${line.slice(0, STEP_LINE_MAX_CHARS)}…`;
  let list = stepsByToolCall.get(toolCallId);
  if (list === undefined) {
    if (stepsByToolCall.size >= MAX_TRACKED_TOOLS) {
      const oldest = stepsByToolCall.keys().next().value;
      if (oldest !== undefined) stepsByToolCall.delete(oldest);
    }
    list = [];
    stepsByToolCall.set(toolCallId, list);
  }
  list.push(clipped);
  if (list.length > SUBAGENT_STEPS_MAX_LINES) list.splice(0, list.length - SUBAGENT_STEPS_MAX_LINES);
}

/** Take (and forget) the steps recorded for a tool call. Empty for every other tool. */
export function takeSubagentSteps(toolCallId: string): string[] {
  const list = stepsByToolCall.get(toolCallId);
  if (list === undefined) return [];
  stepsByToolCall.delete(toolCallId);
  return list;
}

/**
 * Widen a tool's output with the helper's steps: answer first, because that is what the owner came
 * for and `truncateToolOutput` keeps the head, then the steps under a small header.
 */
export function composeSubagentOutput(output: string | undefined, lines: readonly string[]): string | undefined {
  if (lines.length === 0) return output;
  let kept = lines.slice();
  while (kept.length > 1 && kept.join("\n").length > SUBAGENT_STEPS_MAX_CHARS) kept = kept.slice(1);
  const omitted = lines.length - kept.length;
  const head = output === undefined || output === "" ? "" : `${output}\n\n`;
  const dropped = omitted > 0 ? `…（前 ${String(omitted)} 步略）\n` : "";
  return `${head}—— 子任务进展（${String(lines.length)} 步）——\n${dropped}${kept.join("\n")}`;
}
