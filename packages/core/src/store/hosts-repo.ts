import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { HostProfile, HostView } from "@pibot/protocol";
import { OWNER_USER_ID } from "./constants.js";
import { readNullableNumber, readNullableString, readNumber, readString, type Row } from "./rows.js";

export interface HostRecord extends HostView {
  /** the login shell's PATH, given to the bot's commands there (a plain ssh command gets the bare system PATH) */
  loginPath?: string;
}

export interface NewHost {
  id: string;
  name: string;
  host: string;
  port?: number;
  user: string;
  dir?: string;
  hasOwnKey?: boolean;
  via?: string;
}

export type HostPatch = Partial<Omit<NewHost, "id" | "via">> & {
  via?: string | null;
  status?: HostView["status"];
  error?: string | null;
  fingerprint?: string | null;
  lastCheckedAt?: number | null;
  profile?: HostProfile | null;
  loginPath?: string | null;
};

const SELECT_COLUMNS =
  "id, name, host, port, user_name, dir, has_own_key, status, error, fingerprint, last_checked_at, profile, login_path, via";

function parseStatus(value: string): HostView["status"] {
  if (value === "unknown" || value === "ok" || value === "error") return value;
  throw new Error(`unknown host status in database: ${value}`);
}

/** A stored profile, or nothing when the column is empty or not what it should be. */
function readProfile(text: string | null): HostProfile | undefined {
  if (text === null) return undefined;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return undefined; }
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const { os, arch, gpu, tools, claude, codex, freeBytes } = record;
  if (typeof os !== "string" || typeof arch !== "string" || !Array.isArray(tools)) return undefined;
  return {
    os,
    arch,
    ...(typeof gpu === "string" ? { gpu } : {}),
    tools: tools.filter((tool): tool is string => typeof tool === "string"),
    ...(typeof claude === "boolean" ? { claude } : {}),
    ...(typeof codex === "boolean" ? { codex } : {}),
    ...(typeof freeBytes === "number" ? { freeBytes } : {}),
  };
}

function toHost(row: Row): HostRecord {
  const error = readNullableString(row, "error");
  const fingerprint = readNullableString(row, "fingerprint");
  const lastCheckedAt = readNullableNumber(row, "last_checked_at");
  const profile = readProfile(readNullableString(row, "profile"));
  const loginPath = readNullableString(row, "login_path");
  const via = readNullableString(row, "via");
  return {
    id: readString(row, "id"),
    name: readString(row, "name"),
    host: readString(row, "host"),
    port: readNumber(row, "port"),
    user: readString(row, "user_name"),
    dir: readString(row, "dir"),
    hasOwnKey: readNumber(row, "has_own_key") === 1,
    status: parseStatus(readString(row, "status")),
    ...(error === null ? {} : { error }),
    ...(fingerprint === null ? {} : { fingerprint }),
    ...(lastCheckedAt === null ? {} : { lastCheckedAt }),
    ...(profile === undefined ? {} : { profile }),
    ...(loginPath === null ? {} : { loginPath }),
    ...(via === null ? {} : { via }),
  };
}

/** Host configuration and connection status, scoped to the owner. */
export class HostsRepo {
  private readonly db: DatabaseSync;
  private readonly userId: string;

  constructor(db: DatabaseSync, userId = OWNER_USER_ID) {
    this.db = db;
    this.userId = userId;
  }

  list(): HostRecord[] {
    return this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM hosts WHERE user_id = ? ORDER BY id ASC`)
      .all(this.userId)
      .map(toHost);
  }

  get(id: string): HostRecord | undefined {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM hosts WHERE user_id = ? AND id = ?`)
      .get(this.userId, id);
    return row === undefined ? undefined : toHost(row);
  }

  create(input: NewHost): HostRecord {
    this.db
      .prepare(
        `INSERT INTO hosts
         (id, user_id, name, host, port, user_name, dir, has_own_key, via, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown')`,
      )
      .run(
        input.id,
        this.userId,
        input.name,
        input.host,
        input.port ?? 22,
        input.user,
        input.dir ?? "~",
        input.hasOwnKey === true ? 1 : 0,
        input.via ?? null,
      );
    const created = this.get(input.id);
    if (created === undefined) throw new Error(`host not found after insert: ${input.id}`);
    return created;
  }

  update(id: string, patch: HostPatch): HostRecord | undefined {
    const assignments: string[] = [];
    const values: SQLInputValue[] = [];
    if (patch.name !== undefined) { assignments.push("name = ?"); values.push(patch.name); }
    if (patch.host !== undefined) { assignments.push("host = ?"); values.push(patch.host); }
    if (patch.port !== undefined) { assignments.push("port = ?"); values.push(patch.port); }
    if (patch.user !== undefined) { assignments.push("user_name = ?"); values.push(patch.user); }
    if (patch.dir !== undefined) { assignments.push("dir = ?"); values.push(patch.dir); }
    if (patch.hasOwnKey !== undefined) { assignments.push("has_own_key = ?"); values.push(patch.hasOwnKey ? 1 : 0); }
    if (patch.status !== undefined) { assignments.push("status = ?"); values.push(patch.status); }
    if (patch.error !== undefined) { assignments.push("error = ?"); values.push(patch.error); }
    if (patch.fingerprint !== undefined) { assignments.push("fingerprint = ?"); values.push(patch.fingerprint); }
    if (patch.lastCheckedAt !== undefined) { assignments.push("last_checked_at = ?"); values.push(patch.lastCheckedAt); }
    if (patch.profile !== undefined) { assignments.push("profile = ?"); values.push(patch.profile === null ? null : JSON.stringify(patch.profile)); }
    if (patch.loginPath !== undefined) { assignments.push("login_path = ?"); values.push(patch.loginPath); }
    if (patch.via !== undefined) { assignments.push("via = ?"); values.push(patch.via); }
    if (assignments.length === 0) return this.get(id);
    const result = this.db
      .prepare(`UPDATE hosts SET ${assignments.join(", ")} WHERE user_id = ? AND id = ?`)
      .run(...values, this.userId, id);
    return Number(result.changes) === 0 ? undefined : this.get(id);
  }

  delete(id: string): boolean {
    const result = this.db.prepare("DELETE FROM hosts WHERE user_id = ? AND id = ?").run(this.userId, id);
    return Number(result.changes) > 0;
  }
}
