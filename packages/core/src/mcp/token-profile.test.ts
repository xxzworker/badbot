import { describe, expect, it } from "vitest";
import { createMcpStatusTool, createMcpToolDefinitions, type McpDiscoveredTool } from "./tools.js";

/**
 * MCP tools are not part of token-baseline.test.ts: they are deferred behind tool_search and
 * depend on what the owner installed. This profile fixes two fake servers with realistic,
 * verbose descriptions so a change to naming or description trimming has a measured cost.
 *
 * What the model pays for, in the order it appears in a request:
 * - `mcp_status` is a resident tool: its declaration is sent with every request.
 * - The other MCP tools are deferred: their declarations only arrive after tool_search loads them.
 * - tool_search ranks by a document built from name + description + namespace text, so the
 *   namespace line is counted even while the tools stay deferred.
 */

interface FakeServer {
  name: string;
  tools: Array<{ name: string; description: string; inputSchema: unknown }>;
}

/** Roughly the shape of a real server's prose: several sentences, one long, one with a tail. */
const LONG_TAIL = "Do not pass both fields; when neither is set the server falls back to the defaults of the connected account, which may be wrong for a shared workspace.";

const SERVERS: FakeServer[] = [
  {
    name: "github",
    tools: [
      {
        name: "search_code",
        description:
          "Search code across the repositories the connected account can read. Results are ranked by relevance and include the file path, the matching fragment and the repository's default branch. Use this before reading a file when you do not know where something lives. " +
          LONG_TAIL,
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search terms, GitHub code-search syntax allowed." },
            repository: { type: "string", description: "Optional owner/name to scope the search." },
            per_page: { type: "number", description: "Results per page, 1-100. Default 30." },
          },
          required: ["query"],
        },
      },
      {
        name: "create_issue",
        description:
          "Open an issue in a repository. The body is Markdown. Labels and assignees must already exist. Returns the issue number and URL. " +
          LONG_TAIL,
        inputSchema: {
          type: "object",
          properties: {
            repository: { type: "string", description: "owner/name" },
            title: { type: "string" },
            body: { type: "string" },
            labels: { type: "array", items: { type: "string" } },
          },
          required: ["repository", "title"],
        },
      },
      {
        name: "list_pull_requests",
        description:
          "List pull requests for a repository, newest first, with state, author, head and base branches, review decision and the checks summary. " +
          LONG_TAIL,
        inputSchema: {
          type: "object",
          properties: {
            repository: { type: "string" },
            state: { type: "string", enum: ["open", "closed", "all"] },
          },
          required: ["repository"],
        },
      },
      {
        // A server that documents one tool at length, like the GitHub or Slack servers do.
        name: "sync_workspace",
        description:
          "Reconcile a workspace with the remote state. " +
          "First it lists every repository the account can write to, then compares the local checkout's branches with the remote ones, then reports the branches that exist only on one side. Nothing is changed unless apply is true. " +
          "With apply true it creates the missing local branches from their remote counterpart, deletes local branches whose remote is gone when delete_local is also true, and leaves every other branch alone. Conflicts, protected branches and open pull requests are reported but never touched. " +
          "The report names each branch with its state and the reason it was skipped, so a second call after fixing the reported problems is safe and idempotent. " +
          "Use dry_run for a quick check when the owner only wants to know what would change; a dry_run report and an apply report have the same shape. " +
          LONG_TAIL,
        inputSchema: {
          type: "object",
          properties: {
            workspace: { type: "string", description: "Workspace slug or owner/name." },
            apply: { type: "boolean", description: "Apply the changes instead of reporting them." },
            delete_local: { type: "boolean", description: "Also delete local branches whose remote is gone." },
            dry_run: { type: "boolean", description: "Report only; the default when apply is absent." },
          },
          required: ["workspace"],
        },
      },
    ],
  },
  {
    name: "browser",
    tools: [
      {
        name: "browser_navigate",
        description:
          "Navigate the current page to a URL and wait for the page to settle. Returns a snapshot of the page's accessibility tree; take a new snapshot after anything that changes the page. " +
          LONG_TAIL,
        inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
      },
      {
        name: "browser_click",
        description:
          "Click an element found in the latest snapshot, by its reference. The page changes after the click, so snapshot again before the next action. " +
          LONG_TAIL,
        inputSchema: {
          type: "object",
          properties: { element: { type: "string" }, ref: { type: "string" } },
          required: ["ref"],
        },
      },
      {
        name: "browser_snapshot",
        description: "Return the accessibility tree of the current page. Read-only and needs no permission.",
        inputSchema: { type: "object", properties: {} },
      },
    ],
  },
];

function discovered(): McpDiscoveredTool[] {
  return SERVERS.flatMap((server) =>
    server.tools.map((tool) => ({
      serverName: server.name,
      name: tool.name,
      description: tool.description,
      readOnly: true,
      inputSchema: tool.inputSchema,
    })),
  );
}

function declarationChars(tool: { description: string; parameters: unknown }): number {
  return tool.description.length + JSON.stringify(tool.parameters).length;
}

function measure() {
  const tools = createMcpToolDefinitions({
    botId: "main",
    tools: discovered(),
    trustedServers: new Set(),
    approvalGate: { ensureAlways: async () => {} },
    call: async () => ({ content: [] }),
  });
  const status = createMcpStatusTool({
    botId: "main",
    approvalGate: { ensureAlways: async () => {} },
    getStatuses: () => [
      { name: "github", state: "ready" },
      { name: "browser", state: "failed", error: "401 Unauthorized" },
    ],
    restart: async () => {
      throw new Error("offline");
    },
  });
  const perServer = new Map<string, number>();
  let deferred = 0;
  let longestTool = 0;
  for (const tool of tools) {
    const chars = declarationChars(tool);
    deferred += chars;
    longestTool = Math.max(longestTool, chars);
    const server = tool.namespace?.name ?? "";
    perServer.set(server, (perServer.get(server) ?? 0) + chars);
  }
  const searchDocs = tools.map((tool) => `${tool.name} ${tool.description} ${tool.namespace?.name ?? ""} ${tool.namespace?.description ?? ""}`.length);
  return {
    resident: declarationChars(status),
    deferred,
    longestTool,
    perServer: Object.fromEntries(perServer),
    searchDocs: searchDocs.reduce((sum, chars) => sum + chars, 0),
  };
}

describe("MCP token profile (two fake servers)", () => {
  it("reports and bounds the resident status tool plus the deferred tool load", () => {
    const profile = measure();
    // Printed so a change to naming or trimming shows its measured cost in the test log.
    console.log(`mcp token profile: ${JSON.stringify(profile)}`);

    // mcp_status is declared on every request while any MCP server is configured, so it stays small.
    expect(profile.resident).toBeLessThanOrEqual(400);
    // Loading all seven tools of both servers through tool_search stays bounded per tool and in total.
    expect(profile.longestTool).toBeLessThanOrEqual(1_400);
    expect(profile.deferred).toBeLessThanOrEqual(4_500);
    expect(Object.keys(profile.perServer)).toEqual(["mcp__github", "mcp__browser"]);
  });
});
