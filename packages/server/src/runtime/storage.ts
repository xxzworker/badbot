import type { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as core from "@pibot/core";
import { API_BASE, parseModelSettings, type Attachment, type ChatProviderId, type ModelSettings, type ProviderId, type ProviderModelInfo, type SearchEngine } from "@pibot/protocol";
import { applyStoredTimezone, providerModelInfoOf } from "../http-parse.js";
import { loadConfig, type ServerConfig } from "../config.js";
import type { AppStoreLike, HostsRepoLike } from "../contracts.js";
import { chatProviderIds, providerMeta } from "../providers.js";
import { FileSecretsStore } from "../secrets.js";
import type { BotEnvironment } from "./session-factory.js";
import { acquireInstanceLock, type InstanceLock } from "./instance-lock.js";

type Core = typeof core;

export interface StorageDependencies {
  core: Core;
  config: ServerConfig;
  fakeModelEnabled: boolean;
  allowPrivateFetch: boolean;
}

export interface StorageRuntime {
  config: ServerConfig;
  fakeModelEnabled: boolean;
  allowPrivateFetch: boolean;
  publicFetch: ReturnType<Core["createPublicFetch"]>;
  db: DatabaseSync;
  store: AppStoreLike;
  searchIndex: InstanceType<Core["SearchIndex"]>;
  indexTimers: Map<string, NodeJS.Timeout>;
  scheduleSearchIndex(botId: string): void;
  secrets: FileSecretsStore;
  providerExtras(id: string): { baseUrl?: string; model?: string; modelInfo?: ProviderModelInfo; engine?: SearchEngine };
  endpointConfig(id: ProviderId): { baseUrl: string; apiKey?: string; model?: string } | undefined;
  modelSettingsFromStore(): ModelSettings;
  defaultModel: string;
  realDefaultModel: string;
  workspaceDir: string;
  skillsDir: string;
  hosts: HostsRepoLike;
  ssh: InstanceType<Core["SshManager"]>;
  writeMediaFile(fileName: string, bytes: Uint8Array, mimeType: string): Attachment;
  version: string | undefined;
  backfill: ReturnType<Core["backfillSearchIndex"]>;
  migrationBackup: ReturnType<Core["backupBeforeMigrations"]>;
  instanceLock: InstanceLock;
}

function serverVersion(): string | undefined {
  const fromEnv = process.env["PIBOT_VERSION"]?.trim();
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  try {
    return execFileSync("git", ["log", "-1", "--format=%h · %cs"], {
      cwd: dirname(fileURLToPath(import.meta.url)),
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * pibot's own default model, unless only another provider has a key (a newcomer set the one they
 * have, e.g. DEEPSEEK_API_KEY): then that provider's curated model, so it runs without more setup.
 * The curated pick matters — pi's first model for a provider is often the flagship or a preview
 * (openai starts at gpt-4, google at a research preview), which is a poor first impression.
 */
export function builtInDefaultModel(runtimeCore: Pick<Core, "DEFAULT_BOT_MODEL" | "listChatModels">, hasKey: (id: ChatProviderId) => boolean): string {
  const preferred = runtimeCore.DEFAULT_BOT_MODEL;
  const preferredProvider = preferred.slice(0, preferred.indexOf("/"));
  if (chatProviderIds().some((id) => id === preferredProvider && hasKey(id))) return preferred;
  const keyed = chatProviderIds().find((id) => id !== "custom" && hasKey(id));
  if (keyed === undefined) return preferred;
  const models = runtimeCore.listChatModels({ readyProviders: [keyed] });
  const wanted = providerMeta(keyed).defaultModel;
  if (wanted !== undefined) {
    const match = models.find((model) => model.id === `${keyed}/${wanted}`);
    if (match !== undefined) return match.id;
  }
  return models[0]?.id ?? preferred;
}

/** Best effort: a mounted volume owned by another uid, or a WAL file not created yet, must not stop boot. */
function tightenMode(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch {
    // keep the existing mode
  }
}

/** The user who should own the data dir, for the chown hint. */
function ownerHint(): string {
  const sudoUser = process.env["SUDO_USER"]?.trim();
  if (sudoUser !== undefined && sudoUser !== "") return sudoUser;
  const user = process.env["USER"]?.trim();
  return user === undefined || user === "" ? "pibot" : user;
}

/**
 * A read-only data dir or database file used to surface as SQLite's
 * "attempt to write a readonly database" or a bare EROFS during boot. Say what is
 * wrong and how to fix it instead, and stop before anything is half-written.
 */
function storageAccessError(path: string, dataDir: string, detail: string): Error {
  return new Error(
    `BadBot 的数据目录不可写：${path}\n` +
      `数据目录 ${dataDir} 需要能写入数据库（含 -wal/-shm）、媒体文件和实例锁文件。\n` +
      `修法：把目录和文件交给运行 BadBot 的用户，例如 chown -R ${ownerHint()} ${dataDir}；` +
      `如果是只读挂载，改成读写后再启动。\n系统报告：${detail}`,
  );
}

function assertWritable(path: string, dataDir: string): void {
  try {
    accessSync(path, constants.W_OK);
  } catch (error) {
    throw storageAccessError(path, dataDir, error instanceof Error ? error.message : String(error));
  }
}

/** Checked before the instance lock and the database, so the reason is the permission, not the lock. */
function assertWritableStorage(dataDir: string, databasePath: string): void {
  assertWritable(dataDir, dataDir);
  for (const suffix of ["", "-wal", "-shm"] as const) {
    const path = `${databasePath}${suffix}`;
    if (existsSync(path)) assertWritable(path, dataDir);
  }
}

/** The detail stays verbatim: it is the only way to tell a damaged file from a locked one. */
function databaseOpenError(databasePath: string, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(
    `无法打开数据库 ${databasePath}：${detail}\n` +
      "如果文件被截断或损坏，请用数据目录里的备份替换它（BadBot 不会静默重建一个空库）；" +
      "如果是权限或占用问题，确认运行 BadBot 的用户能写这个文件，且没有第二个进程在用它。",
  );
}

/**
 * Rebuilding the search index reads every session file, and one damaged or
 * read-only transcript throws out of the whole loop. Search is derived data
 * that the next start rebuilds, so boot continues without it instead of
 * exiting: the other conversations must still open.
 */
function backfillOrEmpty(
  runtimeCore: Core,
  db: DatabaseSync,
  dataDir: string,
): ReturnType<Core["backfillSearchIndex"]> {
  try {
    return runtimeCore.backfillSearchIndex(db, dataDir);
  } catch (error) {
    console.error("search backfill failed; starting with an unindexed transcript search", error);
    return { files: 0, messages: 0 };
  }
}

export function createStorage(deps: StorageDependencies): StorageRuntime {
  const { core: runtimeCore, config, fakeModelEnabled, allowPrivateFetch } = deps;
  process.env["PI_CACHE_RETENTION"] ??= config.cacheRetention;
  try {
    mkdirSync(config.dataDir, { recursive: true });
  } catch (error) {
    throw storageAccessError(
      config.dataDir,
      config.dataDir,
      error instanceof Error ? error.message : String(error),
    );
  }
  tightenMode(config.dataDir, 0o700);
  const databasePath = runtimeCore.databasePath(config.dataDir);
  assertWritableStorage(config.dataDir, databasePath);
  const instanceLock = acquireInstanceLock(config.dataDir);
  let openedDb: DatabaseSync | undefined;
  try {
    const publicFetch = runtimeCore.createPublicFetch();
    if (fakeModelEnabled) runtimeCore.registerFakeProvider();

    let db: DatabaseSync;
    try {
      db = runtimeCore.openDb(databasePath);
      openedDb = db;
      for (const suffix of ["", "-wal", "-shm"] as const) tightenMode(`${databasePath}${suffix}`, 0o600);
    } catch (error) {
      throw databaseOpenError(databasePath, error);
    }
    const migrationBackup = runtimeCore.backupBeforeMigrations(db, { dataDir: config.dataDir });
    runtimeCore.assertIntegrity(db, databasePath, migrationBackup.path);
    runtimeCore.migrate(db);
    const store: AppStoreLike = {
      owner: new runtimeCore.OwnerRepo(db),
      sessions: new runtimeCore.AuthSessionsRepo(db),
      tokens: new runtimeCore.ApiTokensRepo(db),
      bots: new runtimeCore.BotsRepo(db),
      settings: new runtimeCore.SettingsRepo(db),
      usage: new runtimeCore.UsageRepo(db),
      memories: new runtimeCore.MemoriesRepo(db),
      hosts: new runtimeCore.HostsRepo(db),
    };
    const searchIndex = new runtimeCore.SearchIndex(db);
    store.search = searchIndex;
    applyStoredTimezone(store);
    const backfill = backfillOrEmpty(runtimeCore, db, config.dataDir);
    const indexTimers = new Map<string, NodeJS.Timeout>();
    const scheduleSearchIndex = (botId: string): void => {
      clearTimeout(indexTimers.get(botId));
      indexTimers.set(
        botId,
        setTimeout(() => {
          indexTimers.delete(botId);
          try {
            runtimeCore.indexSessionFile(db, runtimeCore.sessionFilePath(config.dataDir, botId), botId, false);
          } catch (error) {
            console.error("search indexing failed", botId, error);
          }
        }, 300),
      );
    };
    const secrets = new FileSecretsStore(runtimeCore.secretsPath(config.dataDir));
    const providerExtras = (id: string): { baseUrl?: string; model?: string; modelInfo?: ProviderModelInfo; engine?: SearchEngine } => {
      const raw = store.settings.get(`provider:${id}`);
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
      const record = raw as Record<string, unknown>;
      const baseUrl = record["baseUrl"];
      const model = record["model"];
      const modelInfo = providerModelInfoOf(record["modelInfo"]);
      const engine = record["engine"];
      return {
        ...(typeof baseUrl === "string" ? { baseUrl } : {}),
        ...(typeof model === "string" ? { model } : {}),
        ...(modelInfo === undefined ? {} : { modelInfo }),
        ...(engine === "tavily" || engine === "brave" || engine === "searxng" ? { engine } : {}),
      };
    };
    const endpointConfig = (id: ProviderId): { baseUrl: string; apiKey?: string; model?: string } | undefined => {
      const extras = providerExtras(id);
      if (extras.baseUrl === undefined || extras.baseUrl.trim() === "") return undefined;
      const apiKey = secrets.getApiKey(id);
      return {
        baseUrl: extras.baseUrl,
        ...(apiKey !== undefined ? { apiKey } : {}),
        ...(extras.model !== undefined ? { model: extras.model } : {}),
      };
    };
    const hasRealModelKey = chatProviderIds().some((id) => secrets.getApiKey(id) !== undefined);
    const bailian = providerExtras(core.BAILIAN_PROVIDER_ID);
    const bailianModel = bailian.model?.trim();
    const bailianDefault =
      secrets.getApiKey(core.BAILIAN_PROVIDER_ID) !== undefined &&
      bailian.baseUrl?.trim() !== "" &&
      bailianModel !== undefined &&
      bailianModel !== ""
        ? `${core.BAILIAN_PROVIDER_ID}/${bailianModel}`
        : undefined;
    const realDefaultModel = config.model ?? bailianDefault ?? builtInDefaultModel(runtimeCore, (id) => secrets.getApiKey(id) !== undefined);
    const defaultModel = fakeModelEnabled && !hasRealModelKey ? runtimeCore.FAKE_MODEL_ID : realDefaultModel;
    store.bots.seedDefault?.(Date.now(), defaultModel);

    const workspaceDir = resolve(process.env["PIBOT_WORKSPACE"] ?? join(config.dataDir, "workspace"));
    mkdirSync(workspaceDir, { recursive: true });
    const skillsDir = join(workspaceDir, "skills");
    mkdirSync(skillsDir, { recursive: true });
    const hosts = store.hosts;
    if (hosts === undefined) throw new Error("remote host store is unavailable");
    const ssh = new runtimeCore.SshManager({
      dataDir: config.dataDir,
      getHost: (id) => hosts.get(id),
      listHosts: () => hosts.list(),
      updateHost: (id, patch) => {
        hosts.update(id, patch as Parameters<typeof hosts.update>[1]);
      },
    });
    const writeMediaFile = (fileName: string, bytes: Uint8Array, mimeType: string): Attachment => {
      const dir = join(config.dataDir, "media");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, fileName), bytes);
      return { kind: "image", url: `${API_BASE}/media/${fileName}`, name: fileName, mimeType };
    };
    return {
      config,
      fakeModelEnabled,
      allowPrivateFetch,
      publicFetch,
      db,
      store,
      searchIndex,
      indexTimers,
      scheduleSearchIndex,
      secrets,
      providerExtras,
      endpointConfig,
      modelSettingsFromStore: () => parseModelSettings(store.settings.get("model_settings")),
      defaultModel,
      realDefaultModel,
      workspaceDir,
      skillsDir,
      hosts,
      ssh,
      writeMediaFile,
      version: serverVersion(),
      backfill,
      migrationBackup,
      instanceLock,
    };
  } catch (error) {
    try {
      if (openedDb?.isOpen) openedDb.close();
    } catch (cleanupError) {
      console.error("database cleanup after failed storage initialization failed", cleanupError);
    } finally {
      instanceLock.release();
    }
    throw error;
  }
}

export { loadConfig };
