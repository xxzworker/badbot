import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import webpush from "web-push";
import type { ProviderId } from "@pibot/protocol";
import { isRecord } from "./errors.js";
import { envVarNamesFor, isProviderId, providerIds } from "./providers.js";

export interface ProviderSecret {
  apiKey?: string;
}

export interface VapidSecret {
  publicKey: string;
  privateKey: string;
}

export interface TelegramSecret {
  token?: string;
}

export interface FeishuSecret {
  appSecret?: string;
  verificationToken?: string;
}

export type SecretsFile = Partial<Record<ProviderId, ProviderSecret>> & {
  vapid?: VapidSecret;
  telegram?: TelegramSecret;
  feishu?: FeishuSecret;
};

export function maskApiKey(key: string): string {
  if (key.length <= 4) return "…";
  const last = key.slice(-4);
  if (key.startsWith("sk-")) return `sk-…${last}`;
  return `${key.slice(0, 2)}…${last}`;
}

function envKey(id: ProviderId, env: NodeJS.ProcessEnv): string | undefined {
  for (const name of envVarNamesFor(id)) {
    const value = env[name];
    if (value !== undefined && value.trim() !== "") return value;
  }
  return undefined;
}

function parseTelegramSecret(value: unknown): TelegramSecret | undefined {
  if (!isRecord(value)) return undefined;
  const token = value["token"];
  if (typeof token === "string" && token !== "") return { token };
  return undefined;
}

/** Reserved sections of secrets.json; anything else holding an apiKey is a provider entry. */
const RESERVED_KEYS = new Set(["vapid", "telegram", "feishu", "mcp", "secrets", "secretSites", "hooks"]);

function parseSecretsFile(raw: string): SecretsFile {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) return {};
  const file: SecretsFile = {};
  for (const [id, entry] of Object.entries(parsed)) {
    if (RESERVED_KEYS.has(id) || !isRecord(entry)) continue;
    const apiKey = entry["apiKey"];
    if (typeof apiKey === "string" && apiKey !== "") {
      file[id] = { apiKey };
    }
  }
  const vapid = parsed["vapid"];
  if (isRecord(vapid) && typeof vapid["publicKey"] === "string" && typeof vapid["privateKey"] === "string") {
    file.vapid = { publicKey: vapid["publicKey"], privateKey: vapid["privateKey"] };
  }
  const telegram = parseTelegramSecret(parsed["telegram"]);
  if (telegram !== undefined) file.telegram = telegram;
  const feishu = parseFeishuSecret(parsed["feishu"]);
  if (feishu !== undefined) file.feishu = feishu;
  return file;
}

function parseFeishuSecret(value: unknown): FeishuSecret | undefined {
  if (!isRecord(value)) return undefined;
  const secret: FeishuSecret = {};
  const appSecret = value["appSecret"];
  if (typeof appSecret === "string" && appSecret !== "") secret.appSecret = appSecret;
  const verificationToken = value["verificationToken"];
  if (typeof verificationToken === "string" && verificationToken !== "") {
    secret.verificationToken = verificationToken;
  }
  return secret.appSecret !== undefined || secret.verificationToken !== undefined ? secret : undefined;
}

export class FileSecretsStore {
  private readonly filePath: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(filePath: string, env: NodeJS.ProcessEnv = process.env) {
    this.filePath = filePath;
    this.env = env;
  }

  private readDocument(): Record<string, unknown> {
    if (!existsSync(this.filePath)) return {};
    const raw = readFileSync(this.filePath, "utf8");
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed)) return { ...parsed };
    } catch {
      // Falls through: a document we cannot read must never be written over.
    }
    // Set it aside so the next write cannot replace the keys it still holds. backups/ is already
    // off-limits to the bot's file and shell tools; a sibling secrets.json.corrupt-* would not be.
    const dir = join(dirname(this.filePath), "backups");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const aside = join(dir, `secrets.json.corrupt-${Date.now()}`);
    renameSync(this.filePath, aside);
    console.error(`[pibot] secrets.json could not be read; moved to ${aside}. Re-enter keys or fix and move it back.`);
    return {};
  }

  private writeDocument(doc: Record<string, unknown>): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      // Flush before the rename: a power cut must leave the old file or the new one, not an empty one.
      const fd = openSync(temporary, "r");
      try { fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temporary, this.filePath);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  private readFile(): SecretsFile {
    return parseSecretsFile(JSON.stringify(this.readDocument()));
  }

  private writeFile(file: SecretsFile): void {
    const doc = this.readDocument();
    const providerKeys = new Set(Object.keys(file));
    for (const id of providerIds()) providerKeys.add(id);
    for (const id of providerKeys) {
      if (RESERVED_KEYS.has(id)) continue;
      const entry = file[id];
      if (entry === undefined) delete doc[id];
      else doc[id] = entry;
    }
    // Keys outside SecretsFile (e.g. `mcp`) are kept as-is from the document.
    if (file.vapid === undefined) delete doc["vapid"];
    else doc["vapid"] = file.vapid;
    if (file.telegram === undefined) delete doc["telegram"];
    else doc["telegram"] = file.telegram;
    if (file.feishu === undefined) delete doc["feishu"];
    else doc["feishu"] = file.feishu;
    this.writeDocument(doc);
  }

  isFromEnv(id: ProviderId): boolean {
    return envKey(id, this.env) !== undefined;
  }

  getApiKey(id: ProviderId): string | undefined {
    const fromEnv = envKey(id, this.env);
    if (fromEnv !== undefined) return fromEnv;
    const stored = this.readFile()[id]?.apiKey;
    return stored;
  }

  setApiKey(id: ProviderId, apiKey: string | null): void {
    if (this.isFromEnv(id)) {
      return;
    }
    const file = this.readFile();
    if (apiKey === null || apiKey === "") {
      delete file[id];
    } else {
      file[id] = { apiKey };
    }
    this.writeFile(file);
  }

  hint(id: ProviderId): string | undefined {
    const key = this.getApiKey(id);
    if (key === undefined) return undefined;
    return maskApiKey(key);
  }

  getVapid(): VapidSecret | undefined {
    return this.readFile().vapid;
  }

  ensureVapid(): VapidSecret {
    const existing = this.getVapid();
    if (existing !== undefined) return existing;
    const generated = webpush.generateVAPIDKeys();
    const file = this.readFile();
    file.vapid = generated;
    this.writeFile(file);
    return generated;
  }

  getTelegramToken(): string | undefined {
    return this.readFile().telegram?.token;
  }

  setTelegramToken(token: string | null): void {
    const file = this.readFile();
    if (token === null || token === "") {
      delete file.telegram;
    } else {
      file.telegram = { token };
    }
    this.writeFile(file);
  }

  getFeishu(): FeishuSecret {
    return this.readFile().feishu ?? {};
  }

  setFeishu(patch: { appSecret?: string | null; verificationToken?: string | null }): void {
    const file = this.readFile();
    const current = file.feishu ?? {};
    if (patch.appSecret !== undefined) {
      if (patch.appSecret === null || patch.appSecret === "") delete current.appSecret;
      else current.appSecret = patch.appSecret;
    }
    if (patch.verificationToken !== undefined) {
      if (patch.verificationToken === null || patch.verificationToken === "") {
        delete current.verificationToken;
      } else {
        current.verificationToken = patch.verificationToken;
      }
    }
    if (current.appSecret === undefined && current.verificationToken === undefined) {
      delete file.feishu;
    } else {
      file.feishu = current;
    }
    this.writeFile(file);
  }

  /** Env values stored under secrets.json `mcp.<name>.*`. */
  getMcpEnv(name: string): Record<string, string> {
    const mcp = this.readDocument()["mcp"];
    if (!isRecord(mcp)) return {};
    const entry = mcp[name];
    if (!isRecord(entry)) return {};
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(entry)) {
      if (typeof value === "string" && value !== "") env[key] = value;
    }
    return env;
  }

  setMcpEnv(name: string, env: Record<string, string>): void {
    const doc = this.readDocument();
    const mcp = isRecord(doc["mcp"]) ? { ...doc["mcp"] } : {};
    const cleaned: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
      if (value !== "") cleaned[key] = value;
    }
    if (Object.keys(cleaned).length === 0) {
      delete mcp[name];
    } else {
      mcp[name] = cleaned;
    }
    if (Object.keys(mcp).length === 0) {
      delete doc["mcp"];
    } else {
      doc["mcp"] = mcp;
    }
    this.writeDocument(doc);
  }

  deleteMcpEnv(name: string): void {
    this.setMcpEnv(name, {});
  }

  getHookToken(botId: string): string | undefined {
    const hooks = this.readDocument()["hooks"];
    if (!isRecord(hooks)) return undefined;
    const entry = hooks[botId];
    if (!isRecord(entry)) return undefined;
    const token = entry["token"];
    return typeof token === "string" && token !== "" ? token : undefined;
  }

  setHookToken(botId: string, token: string | null): void {
    const doc = this.readDocument();
    const hooks = isRecord(doc["hooks"]) ? { ...doc["hooks"] } : {};
    if (token === null || token === "") {
      delete hooks[botId];
    } else {
      hooks[botId] = { token };
    }
    if (Object.keys(hooks).length === 0) {
      delete doc["hooks"];
    } else {
      doc["hooks"] = hooks;
    }
    this.writeDocument(doc);
  }

  /**
   * Read a secret by key name (e.g. "GITHUB_TOKEN", or provider names/env vars).
   * Checks provider keys first, then secrets.json doc.secrets[name].
   */
  getSecret(name: string): string | undefined {
    if (isProviderId(name)) {
      return this.getApiKey(name);
    }
    for (const id of providerIds()) {
      if (envVarNamesFor(id).includes(name)) {
        return this.getApiKey(id);
      }
    }
    const doc = this.readDocument();
    const secrets = isRecord(doc["secrets"]) ? doc["secrets"] : undefined;
    if (isRecord(secrets)) {
      const val = secrets[name];
      if (typeof val === "string" && val !== "") return val;
    }
    return undefined;
  }

  /**
   * A secret the owner typed into a request_secret card, with its site binding.
   * Only `secrets.<name>`: provider keys, MCP env and hook tokens never resolve here.
   */
  getSiteSecret(name: string): { value: string; site: string | undefined } | undefined {
    const doc = this.readDocument();
    const value = isRecord(doc["secrets"]) ? doc["secrets"][name] : undefined;
    if (typeof value !== "string" || value === "") return undefined;
    const site = isRecord(doc["secretSites"]) ? doc["secretSites"][name] : undefined;
    return { value, site: typeof site === "string" && site !== "" ? site : undefined };
  }

  /** Names (and site bindings) of the request_secret values, never the values. */
  listSiteSecrets(): Array<{ name: string; site?: string }> {
    const doc = this.readDocument();
    if (!isRecord(doc["secrets"])) return [];
    const sites = isRecord(doc["secretSites"]) ? doc["secretSites"] : {};
    return Object.keys(doc["secrets"]).sort().map((name) => {
      const site = sites[name];
      return typeof site === "string" && site !== "" ? { name, site } : { name };
    });
  }

  /** Drop one request_secret value and its site; false when there was none. Provider keys stay. */
  forgetSiteSecret(name: string): boolean {
    const doc = this.readDocument();
    if (!isRecord(doc["secrets"]) || !Object.hasOwn(doc["secrets"], name)) return false;
    const secrets = { ...doc["secrets"] };
    delete secrets[name];
    if (Object.keys(secrets).length === 0) delete doc["secrets"];
    else doc["secrets"] = secrets;
    if (isRecord(doc["secretSites"])) {
      const sites = { ...doc["secretSites"] };
      delete sites[name];
      if (Object.keys(sites).length === 0) delete doc["secretSites"];
      else doc["secretSites"] = sites;
    }
    this.writeDocument(doc);
    return true;
  }

  /**
   * Save a secret by key name.
   * If key name matches a provider or its env var, routes to setApiKey.
   * Otherwise stores in secrets.json under doc.secrets[name].
   */
  setSecret(name: string, value: string | null, site?: string): void {
    if (isProviderId(name)) {
      this.setApiKey(name, value);
      return;
    }
    for (const id of providerIds()) {
      if (envVarNamesFor(id).includes(name)) {
        this.setApiKey(id, value);
        return;
      }
    }
    const doc = this.readDocument();
    const secrets = isRecord(doc["secrets"]) ? { ...doc["secrets"] } : {};
    if (value === null || value === "") {
      delete secrets[name];
    } else {
      secrets[name] = value;
    }
    if (Object.keys(secrets).length === 0) {
      delete doc["secrets"];
    } else {
      doc["secrets"] = secrets;
    }
    // A new value without a site drops the old binding: the binding always matches the value.
    const sites = isRecord(doc["secretSites"]) ? { ...doc["secretSites"] } : {};
    if (value === null || value === "" || site === undefined) {
      delete sites[name];
    } else {
      sites[name] = site;
    }
    if (Object.keys(sites).length === 0) {
      delete doc["secretSites"];
    } else {
      doc["secretSites"] = sites;
    }
    this.writeDocument(doc);
  }
}
