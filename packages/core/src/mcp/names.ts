const MAX_TOOL_NAME = 64;
const PREFIX = "mcp__";
const SEPARATOR = "__";
/** Room kept for the server part when the tool name is short enough, so servers stay tellable apart. */
const MIN_SERVER_CHARS = 8;

/** MCP tools are registered as mcp__<server>__<tool>, [a-zA-Z0-9_], ≤ 64 chars. */
export function sanitizeMcpToolName(server: string, tool: string): string {
  return buildMcpToolName(server.replace(/[^a-zA-Z0-9_]/g, "_"), tool.replace(/[^a-zA-Z0-9_]/g, "_"), "");
}

export function uniqueMcpToolName(server: string, tool: string, taken: ReadonlySet<string>): string {
  const serverPart = server.replace(/[^a-zA-Z0-9_]/g, "_");
  const toolPart = tool.replace(/[^a-zA-Z0-9_]/g, "_");
  const base = buildMcpToolName(serverPart, toolPart, "");
  if (!taken.has(base)) return base;
  for (let index = 2; ; index += 1) {
    const candidate = buildMcpToolName(serverPart, toolPart, `_${String(index)}`);
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * A long server name must not eat the tool name: the model picks a tool by it, and two tools of the
 * same server clipped at the same place look identical. So the tool part is kept whole and the
 * server part gives up characters first; only a tool name longer than the whole budget is clipped.
 * The uniqueness suffix sits at the end, where it cannot hide the tool name.
 */
function buildMcpToolName(serverPart: string, toolPart: string, suffix: string): string {
  const room = Math.max(1, MAX_TOOL_NAME - PREFIX.length - SEPARATOR.length - suffix.length);
  const toolRoom = Math.max(1, room - Math.min(serverPart.length, MIN_SERVER_CHARS));
  const tool = toolPart.length <= toolRoom ? toolPart : toolPart.slice(0, toolRoom);
  const serverRoom = Math.max(0, room - tool.length);
  const server = serverPart.slice(0, serverRoom);
  return `${PREFIX}${server}${SEPARATOR}${tool}${suffix}`;
}
