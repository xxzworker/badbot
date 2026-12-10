import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  AGENT_RUNTIME_PROMPT_SECTIONS,
  ASK_USER_PROMPT_SECTION,
  CODING_PROMPT_SECTION,
  MESSAGE_ROOM_PROMPT_SECTION,
  MESSAGE_USER_PROMPT_SECTION,
  SUBAGENT_PROMPT_SECTION,
  teammatesPromptSection,
  toolGuidelinesSection,
} from "./prompts.js";
import { DEFAULT_SYSTEM_PROMPT, createPiBotSession } from "./bot-session.js";
import { registerFakeProvider, setFakeProviderResponses } from "./fake-provider.js";
import { BUILTIN_SKILLS_DIR, SKILLS_PROMPT_SECTION } from "./skills.js";
import { ASK_BOT_PROMPT_SECTION, createAskBotRuntime } from "./asks/runtime.js";
import { openDb } from "./store/db.js";
import { migrate } from "./store/migrations.js";
import { createUpdatePlanTool } from "./tools/update-plan.js";
import { createWakeupTools, type WakeupToolDeps } from "./tools/wakeups.js";
import { createParentMemoryTools } from "./memory/tool-sets.js";
import { createSearchTools } from "./memory/search-tool.js";
import { createWebTools } from "./tools/web.js";
import { createGenerateImageTool } from "./tools/image.js";
import { createMessageUserTool } from "./tools/message-user.js";
import { createMessageRoomTool } from "./tools/message-room.js";
import { createAskUserTool } from "./tools/ask-user.js";
import { createShellToolDefinitions } from "./exec/shell-tools.js";
import { createSshTool } from "./remote/tool.js";
import { backgroundStarter, createJobTools } from "./jobs/tools.js";
import type { JobRuntime } from "./jobs/runtime.js";
import { createAttachFileTool } from "./tools/attach-file.js";
import { createWatchVideoTool } from "./tools/watch-video.js";
import { createSubagentTools } from "./tools/subagent.js";
import { createRoomAdminTools } from "./tools/room-admin.js";

/**
 * Locks the fixed per-request overhead of a normal direct conversation: the effective system
 * prompt plus the tool declarations pi actually sends. Every pibot tool is declared up front so the
 * tool list never changes mid-conversation (that would cost the prompt cache the whole history);
 * this test keeps that fixed part from creeping. The fixed values below explain which item grew
 * when a baseline check fails.
 *
 * The two profiles mirror main.ts's createBotSession (direct chat, no room, default capabilities)
 * with offline stubs. main.ts builds its tool list inline around closures, so this test repeats
 * the same order instead of refactoring that shared file.
 */

const STEER = "prompt.runtime.steer";
const PLAN = "prompt.runtime.plan";
const RECALL = "prompt.runtime.recall";
const WAKEUP = "prompt.runtime.wakeup";
const CREDENTIALS = "prompt.runtime.credentials";
const DELIVERY = "prompt.runtime.delivery";

interface Profile {
  name: "plain" | "shell";
  tools: ToolDefinition[];
  sections: Array<{ key: string; text: string }>;
  skills: boolean;
}

interface Baseline {
  /** Baseline total characters: effective prompt + declared tool schemas. */
  total: number;
  /** Every measured item, used only to explain a failed total. */
  items: Record<string, number>;
}

const BASELINE: Record<Profile["name"], Baseline> = {
  plain: {
    total: 9073,
    items: {
      "prompt.preamble": 2502,
      "prompt.cwd": 23,
      "prompt.skills": 0,
      "prompt.base": 219,
      [STEER]: 130,
      [PLAN]: 147,
      [RECALL]: 56,
      [WAKEUP]: 448,
      [CREDENTIALS]: 119,
      [DELIVERY]: 251,
      "prompt.subagent": 332,
      "prompt.message_user": 201,
      "prompt.message_room": 138,
      "prompt.ask_user": 120,
      "prompt.ask_bot": 319,
      "tool.update_plan": 468,
      "tool.update_routine": 661,
      "tool.memory": 656,
      "tool.recall_memory": 328,
      "tool.read_note": 168,
      "tool.session_search": 444,
      "tool.web_search": 311,
      "tool.web_fetch": 185,
      "tool.generate_image": 207,
      "tool.watch_video": 321,
      "tool.run_subagent": 727,
      "tool.message_subagent": 171,
      "tool.check_subagent": 90,
      "tool.create_room": 269,
      "tool.update_room": 367,
      "tool.message_user": 107,
      "tool.message_room": 388,
      "tool.ask_user": 274,
      "tool.ask_bot": 572,
    },
  },
  shell: {
    total: 16200,
    items: {
      "prompt.preamble": 3488,
      "prompt.cwd": 23,
      "prompt.skills": 3049,
      "prompt.base": 219,
      [STEER]: 130,
      [PLAN]: 147,
      [RECALL]: 56,
      [WAKEUP]: 448,
      [CREDENTIALS]: 119,
      [DELIVERY]: 251,
      "prompt.workspace": 112,
      "prompt.coding": 136,
      "prompt.subagent": 332,
      "prompt.message_user": 201,
      "prompt.message_room": 138,
      "prompt.ask_user": 120,
      "prompt.ask_bot": 319,
      "prompt.skills_instruction": 65,
      "prompt.guidelines": 665,
      "tool.update_plan": 468,
      "tool.update_routine": 661,
      "tool.memory": 656,
      "tool.recall_memory": 328,
      "tool.read_note": 168,
      "tool.session_search": 444,
      "tool.web_search": 311,
      "tool.web_fetch": 185,
      "tool.generate_image": 207,
      "tool.watch_video": 321,
      "tool.run_subagent": 727,
      "tool.message_subagent": 171,
      "tool.check_subagent": 90,
      "tool.create_room": 269,
      "tool.update_room": 367,
      "tool.message_user": 107,
      "tool.message_room": 388,
      "tool.ask_user": 274,
      "tool.ask_bot": 572,
      "tool.read": 304,
      "tool.write": 225,
      "tool.edit": 776,
      "tool.bash": 354,
      "tool.ssh": 958,
      "tool.check_job": 162,
      "tool.stop_job": 144,
      "tool.attach_file": 167,
    },
  },
};

const noop = async (): Promise<void> => undefined;

function profileTools(profile: "plain" | "shell", dirs: { dataDir: string; mediaDir: string }, db: ReturnType<typeof openDb>): ToolDefinition[] {
  const startBackground = backgroundStarter({} as JobRuntime, "main");
  const shellTools: ToolDefinition[] = profile === "shell"
    ? [
        ...createShellToolDefinitions({
          botId: "main",
          cwd: dirs.dataDir,
          dataDir: dirs.dataDir,
          startBackground,
        }),
        createSshTool({
          botId: "main",
          listHosts: () => [],
          ssh: { run: async () => ({ output: Buffer.from(""), exitCode: 0, timedOut: false }) },
          startBackground,
        }),
        ...createJobTools({} as JobRuntime, "main"),
        createAttachFileTool({ cwd: dirs.dataDir, mediaDir: dirs.mediaDir, mediaUrl: (name) => `/media/${name}` }),
      ]
    : [];
  const asks = createAskBotRuntime({ dataDir: dirs.dataDir, listBots: () => [], deliver: noop, notice: () => undefined });
  return [
    createUpdatePlanTool({ setItems: () => undefined, getItems: () => [] }),
    ...createWakeupTools({} as unknown as WakeupToolDeps),
    ...createParentMemoryTools({ store: db, botId: "main", dataDir: dirs.dataDir }),
    ...createSearchTools({ store: db, botId: "main" }),
    ...createWebTools({ fetch: async () => new Response(""), getSearchConfig: () => ({}), offline: true }),
    createGenerateImageTool({
      fetch: async () => new Response(""),
      writeMedia: () => ({ kind: "image", url: "", name: "x", size: 0 }),
      getConfig: () => undefined,
      fake: true,
    }),
    createWatchVideoTool({ cwd: dirs.dataDir, mediaDir: dirs.mediaDir }),
    ...shellTools,
    ...createSubagentTools({
      botId: "main",
      createChild: async () => ({ prompt: async () => "", abort: noop, dispose: noop }),
    }),
    ...(createRoomAdminTools({
      selfBotId: "main",
      listRooms: () => [],
      listBots: () => [],
      createRoom: () => {
        throw new Error("offline");
      },
      updateRoom: () => {
        throw new Error("offline");
      },
    }) as ToolDefinition[]),
    createMessageUserTool(),
    createMessageRoomTool({ listRooms: () => [], post: noop }),
    createAskUserTool({ botId: "main", gate: { open: () => undefined } }),
    asks.createTool("main"),
  ];
}

function promptSections(profile: "plain" | "shell", cwd: string): Array<{ key: string; text: string }> {
  const runtime = [
    { key: STEER, text: AGENT_RUNTIME_PROMPT_SECTIONS[0] ?? "" },
    { key: PLAN, text: AGENT_RUNTIME_PROMPT_SECTIONS[1] ?? "" },
    { key: RECALL, text: AGENT_RUNTIME_PROMPT_SECTIONS[2] ?? "" },
    { key: WAKEUP, text: AGENT_RUNTIME_PROMPT_SECTIONS[3] ?? "" },
    { key: CREDENTIALS, text: AGENT_RUNTIME_PROMPT_SECTIONS[4] ?? "" },
    { key: DELIVERY, text: AGENT_RUNTIME_PROMPT_SECTIONS[5] ?? "" },
  ];
  const shared = [
    { key: "prompt.subagent", text: SUBAGENT_PROMPT_SECTION },
    { key: "prompt.message_user", text: MESSAGE_USER_PROMPT_SECTION },
    { key: "prompt.message_room", text: MESSAGE_ROOM_PROMPT_SECTION },
    { key: "prompt.ask_user", text: ASK_USER_PROMPT_SECTION },
    { key: "prompt.ask_bot", text: ASK_BOT_PROMPT_SECTION },
  ];
  if (profile === "plain") return [...runtime, ...shared];
  return [
    ...runtime,
    {
      key: "prompt.workspace",
      text: `工作区：${cwd}。超过两分钟的工作用 bash 并设 background: true；危险命令会先请求用户确认。给用户做好的文件用 attach_file 附上；多个文件在同一条消息里一起附，只附最要紧的几个。`,
    },
    { key: "prompt.coding", text: CODING_PROMPT_SECTION },
    ...shared,
    { key: "prompt.skills_instruction", text: SKILLS_PROMPT_SECTION },
  ];
}

interface CapturedSystemMessage {
  role: string;
  content: unknown;
  sections?: Record<string, string | null>;
  toolsAdded?: ReadonlyArray<{ name: string; parameters: unknown }>;
  toolsRemoved?: ReadonlyArray<{ name: string }>;
}

interface Footprint {
  prompt: string;
  sections: Record<string, string>;
  tools: Array<{ name: string; schema: number }>;
}

/** Replays pi's system-message sections and tool deltas into the request the model receives. */
function replay(messages: readonly unknown[], normalize: (text: string) => string): Footprint {
  const content: string[] = [];
  const sections = new Map<string, string>();
  const tools = new Map<string, { name: string; parameters: unknown }>();
  for (const raw of messages) {
    const message = raw as CapturedSystemMessage;
    if (message.role !== "system") continue;
    if (typeof message.content === "string" && message.content.length > 0) content.push(message.content);
    for (const [name, value] of Object.entries(message.sections ?? {})) {
      if (value === null) sections.delete(name);
      else sections.set(name, value);
    }
    for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
    for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
  }
  return {
    prompt: normalize([...content, ...sections.values()].filter((part) => part.length > 0).join("\n\n")),
    sections: Object.fromEntries([...sections].map(([name, value]) => [name, normalize(value)])),
    tools: [...tools.values()].map((tool) => ({ name: tool.name, schema: JSON.stringify(tool.parameters).length })),
  };
}

describe("per-request token baseline", () => {
  it("keeps the plain and shell profiles within 110% of the recorded baseline", async () => {
    registerFakeProvider();
    const root = mkdtempSync(join(tmpdir(), "pibot-token-baseline-"));
    const dataDir = join(root, "data");
    const mediaDir = join(dataDir, "media");
    const normalize = (text: string): string => text.split(root).join("<tmp>").split(BUILTIN_SKILLS_DIR).join("<builtin-skills>");
    const db = openDb(":memory:");
    migrate(db);
    try {
      for (const name of ["plain", "shell"] as const) {
        const sections = promptSections(name, dataDir);
        const tools = profileTools(name, { dataDir, mediaDir }, db);
        let captured: Parameters<FauxResponseFactory>[0] | undefined;
        setFakeProviderResponses([
          (context) => {
            captured = context;
            return fauxAssistantMessage("ok");
          },
        ]);
        const session = await createPiBotSession({
          botId: "main",
          dataDir,
          model: "fake/echo",
          ...(name === "shell" ? { builtinSkills: true } : {}),
          systemPrompt: DEFAULT_SYSTEM_PROMPT,
          promptSections: sections.map((section) => section.text),
          getVolatileSections: () => [teammatesPromptSection("main", [])],
          tools,
        });
        try {
          await session.prompt("hi");
        } finally {
          await session.dispose();
        }
        const footprint = replay(captured?.messages ?? [], normalize);
        const assembled = [
          { key: "prompt.base", text: DEFAULT_SYSTEM_PROMPT },
          ...sections,
          { key: "prompt.guidelines", text: toolGuidelinesSection(tools) },
        ]
          .map((part) => ({ key: part.key, text: normalize(part.text) }))
          .filter((part) => part.text.length > 0);
        const preamble = assembled.map((part) => part.text).join("\n\n");
        expect(footprint.sections.preamble, `${name}: preamble no longer matches its parts; update the test`).toBe(preamble);
        const items: Record<string, number> = {
          "prompt.preamble": footprint.sections.preamble?.length ?? 0,
          "prompt.cwd": footprint.sections.cwd?.length ?? 0,
          "prompt.skills": footprint.sections.skills?.length ?? 0,
          ...Object.fromEntries(assembled.map((part) => [part.key, part.text.length])),
          ...Object.fromEntries(footprint.tools.map((tool) => [`tool.${tool.name}`, tool.schema])),
        };
        const total = footprint.prompt.length + footprint.tools.reduce((sum, tool) => sum + tool.schema, 0);
        const expected = BASELINE[name];
        const limit = Math.ceil(expected.total * 1.1);
        if (total > limit) {
          const changes = [...new Set([...Object.keys(items), ...Object.keys(expected.items)])]
            .map((key) => ({ key, delta: (items[key] ?? 0) - (expected.items[key] ?? 0) }))
            .filter((change) => change.delta !== 0)
            .sort((a, b) => b.delta - a.delta)
            .slice(0, 5)
            .map((change) => `${change.key} ${change.delta > 0 ? "+" : ""}${String(change.delta)}`);
          expect.fail(
            `${name} request overhead grew from ${String(expected.total)} to ${String(total)} chars (limit ${String(limit)}). `
            + `Changed items: ${changes.join(", ") || "none measured"}.`,
          );
        }
        expect(total).toBeLessThanOrEqual(limit);
      }
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
});
