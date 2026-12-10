import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  DEFAULT_CAPABILITIES,
  isThinkingLevel,
  type BotCapabilities,
  type BotConfigView,
  type BusyInputMode,
  type QuietHours,
  type ThinkingLevelSetting,
} from "@pibot/protocol";
import { readNumber, readNullableNumber, readNullableString, readString, type Row } from "./rows.js";
import { DEFAULT_BOT_MODEL, OWNER_USER_ID } from "./constants.js";

export interface NewBot {
  id: string;
  name: string;
  avatar?: string | null;
  persona?: string;
  model?: string;
  /** null = the server's PIBOT_CONTEXT_BUDGET; 0 = the model's full window */
  contextBudgetTokens?: number | null;
  /** null = follow ModelSettings.thinkingLevel */
  thinkingLevel?: ThinkingLevelSetting | null;
  busyMode?: BusyInputMode;
  quietHours?: QuietHours | null;
  capabilities?: Partial<BotCapabilities>;
  machine?: string | null;
  createdAt?: number;
  updatedAt?: number;
}

export type BotPatch = Partial<Omit<NewBot, "id">>;

const SELECT_COLUMNS =
  "id, name, avatar, persona, model, context_budget_tokens, thinking_level, busy_mode, quiet_hours_json, capabilities_json, machine, created_at, updated_at";

/** An unknown stored value reads as "follow the default" rather than failing the whole bot list. */
function parseThinkingLevel(raw: string | null): ThinkingLevelSetting | null {
  return isThinkingLevel(raw) ? raw : null;
}

function parseBusyMode(value: string): BusyInputMode {
  switch (value) {
    case "steer":
    case "queue":
    case "interrupt":
      return value;
    default:
      throw new Error(`unknown busy_mode in database: ${value}`);
  }
}

function parseQuietHours(raw: string | null): QuietHours | null {
  if (raw === null) return null;
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("quiet_hours_json: expected object");
  }
  const record = parsed as Record<string, unknown>;
  const start = record["start"];
  const end = record["end"];
  if (typeof start !== "string" || typeof end !== "string") {
    throw new Error("quiet_hours_json: expected start and end strings");
  }
  return { start, end };
}

function serializeQuietHours(value: QuietHours | null): string | null {
  if (value === null) return null;
  return JSON.stringify(value);
}

/** Unknown or missing keys fall back to DEFAULT_CAPABILITIES. */
export function parseCapabilities(raw: string | null): BotCapabilities {
  if (raw === null) return { ...DEFAULT_CAPABILITIES };
  const parsed: unknown = JSON.parse(raw);
  const record = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  const flag = (key: keyof BotCapabilities): boolean => {
    const value = record[key];
    return typeof value === "boolean" ? value : DEFAULT_CAPABILITIES[key];
  };
  return { web: flag("web"), image: flag("image"), shell: flag("shell"), mcp: flag("mcp"), memory: flag("memory") };
}

function toBot(row: Row): BotConfigView {
  return {
    id: readString(row, "id"),
    name: readString(row, "name"),
    avatar: readNullableString(row, "avatar"),
    persona: readString(row, "persona"),
    model: readString(row, "model"),
    contextBudgetTokens: readNullableNumber(row, "context_budget_tokens"),
    thinkingLevel: parseThinkingLevel(readNullableString(row, "thinking_level")),
    busyMode: parseBusyMode(readString(row, "busy_mode")),
    quietHours: parseQuietHours(readNullableString(row, "quiet_hours_json")),
    capabilities: parseCapabilities(readNullableString(row, "capabilities_json")),
    machine: readNullableString(row, "machine"),
    createdAt: readNumber(row, "created_at"),
    updatedAt: readNumber(row, "updated_at"),
  };
}

export const DEFAULT_BOT_SEED: Omit<NewBot, "createdAt" | "updatedAt"> = {
  id: "main",
  name: "管家",
  avatar: null,
  persona: "",
  model: DEFAULT_BOT_MODEL,
  busyMode: "steer",
  quietHours: null,
};

/** Bot configs (BotConfigView columns), scoped to the owner. */
export class BotsRepo {
  private readonly db: DatabaseSync;
  private readonly userId: string;

  constructor(db: DatabaseSync, userId = OWNER_USER_ID) {
    this.db = db;
    this.userId = userId;
  }

  count(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM bots WHERE user_id = ?")
      .get(this.userId);
    if (row === undefined) return 0;
    return readNumber(row, "count");
  }

  list(): BotConfigView[] {
    return this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM bots WHERE user_id = ? ORDER BY created_at ASC, id ASC`,
      )
      .all(this.userId)
      .map(toBot);
  }

  get(id: string): BotConfigView | undefined {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM bots WHERE user_id = ? AND id = ?`)
      .get(this.userId, id);
    return row === undefined ? undefined : toBot(row);
  }

  create(input: NewBot): BotConfigView {
    if (this.get(input.id) !== undefined) {
      throw new Error(`bot already exists: ${input.id}`);
    }
    const now = input.createdAt ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO bots
           (id, user_id, name, avatar, persona, model, context_budget_tokens, thinking_level, busy_mode, quiet_hours_json, capabilities_json, machine, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        this.userId,
        input.name,
        input.avatar === undefined ? null : input.avatar,
        input.persona ?? "",
        input.model ?? DEFAULT_BOT_MODEL,
        input.contextBudgetTokens ?? null,
        input.thinkingLevel ?? null,
        input.busyMode ?? "steer",
        serializeQuietHours(input.quietHours === undefined ? null : input.quietHours),
        input.capabilities === undefined ? null : JSON.stringify({ ...DEFAULT_CAPABILITIES, ...input.capabilities }),
        input.machine ?? null,
        now,
        input.updatedAt ?? now,
      );
    const bot = this.get(input.id);
    if (bot === undefined) {
      throw new Error(`bot not found after insert: ${input.id}`);
    }
    return bot;
  }

  /** Inserts the default main/管家 bot when the table is empty. */
  seedDefault(now = Date.now(), model = DEFAULT_BOT_MODEL): BotConfigView | undefined {
    if (this.count() > 0) return undefined;
    return this.create({ ...DEFAULT_BOT_SEED, model, createdAt: now, updatedAt: now });
  }

  update(id: string, patch: BotPatch): BotConfigView | undefined {
    const assignments: string[] = [];
    const values: SQLInputValue[] = [];
    if (patch.name !== undefined) {
      assignments.push("name = ?");
      values.push(patch.name);
    }
    if (patch.avatar !== undefined) {
      assignments.push("avatar = ?");
      values.push(patch.avatar);
    }
    if (patch.persona !== undefined) {
      assignments.push("persona = ?");
      values.push(patch.persona);
    }
    if (patch.model !== undefined) {
      assignments.push("model = ?");
      values.push(patch.model);
    }
    if (patch.contextBudgetTokens !== undefined) {
      assignments.push("context_budget_tokens = ?");
      values.push(patch.contextBudgetTokens);
    }
    if (patch.thinkingLevel !== undefined) {
      assignments.push("thinking_level = ?");
      values.push(patch.thinkingLevel);
    }
    if (patch.busyMode !== undefined) {
      assignments.push("busy_mode = ?");
      values.push(patch.busyMode);
    }
    if (patch.quietHours !== undefined) {
      assignments.push("quiet_hours_json = ?");
      values.push(serializeQuietHours(patch.quietHours));
    }
    if (patch.capabilities !== undefined) {
      const current = this.get(id)?.capabilities ?? DEFAULT_CAPABILITIES;
      assignments.push("capabilities_json = ?");
      values.push(JSON.stringify({ ...current, ...patch.capabilities }));
    }
    if (patch.machine !== undefined) {
      assignments.push("machine = ?");
      values.push(patch.machine);
    }
    const updatedAt = patch.updatedAt ?? Date.now();
    assignments.push("updated_at = ?");
    values.push(updatedAt);
    const result = this.db
      .prepare(`UPDATE bots SET ${assignments.join(", ")} WHERE user_id = ? AND id = ?`)
      .run(...values, this.userId, id);
    if (Number(result.changes) === 0) return undefined;
    return this.get(id);
  }

  delete(id: string): boolean {
    const result = this.db
      .prepare("DELETE FROM bots WHERE user_id = ? AND id = ?")
      .run(this.userId, id);
    return Number(result.changes) > 0;
  }
}
