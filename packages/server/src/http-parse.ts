import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, renameSync, type Stats } from "node:fs";
import { basename, join, posix, resolve, sep } from "node:path";
import type { FastifyRequest } from "fastify";
import {
  APPROVAL_MODES,
  DEFAULT_PREFERENCES,
  DEFAULT_SECURITY,
  MAX_UPLOAD_BYTES,
  mediaTypeOf,
  type Attachment,
  type AuthSessionView,
  type BackupInfo,
  type BotCapabilities,
  type BusyInputMode,
  type BotConfigView,
  type DataInfo,
  type ModelOption,
  type ModelSettings,
  type Preferences,
  type Profile,
  type ProviderModelInfo,
  type ProviderId,
  type ProviderView,
  type QuietHours,
  type SearchEngine,
  type SecuritySettings,
  type ThemePreference,
  type TimezoneSettings,
} from "@pibot/protocol";
import { parseModelSettings } from "@pibot/protocol";
import { rebuildBotSession } from "./event-subscription.js";
import type { HttpDeps } from "./routes.js";
import type { AppStoreLike, AuthSessionRecord, BotRuntimeLike, OwnerRecord, PromptImage } from "./contracts.js";
import { describeError, HttpError, isRecord } from "./errors.js";
import { MIN_CONTEXT_BUDGET_TOKENS } from "./config.js";
import { isModelEnabled, isThinkingLevel, type ThinkingLevelSetting } from "@pibot/protocol";
import { isProviderId, providerIsReady, providerMeta } from "./providers.js";

const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;
const SETTINGS_SECURITY = "security";
const SETTINGS_BACKUP = "backup";
const SETTINGS_TIMEZONE = "timezone";
const SETTINGS_MODELS = "model_settings";

export type Principal =
  | { kind: "session"; session: AuthSessionRecord; token: string; csrfToken: string }
  | { kind: "token"; tokenId?: string };

export function asRecord(body: unknown): Record<string, unknown> {
  if (!isRecord(body)) {
    throw new HttpError(400, "validation", "请求体必须是 JSON 对象");
  }
  return body;
}

export function parseMutedBots(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return [...new Set(value.filter((item): item is string => typeof item === "string"))];
}

export function parsePreferences(raw: string): Preferences {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return { ...DEFAULT_PREFERENCES };
    const theme = parsed["theme"];
    const enterToSend = parsed["enterToSend"];
    const notifyOnProactive = parsed["notifyOnProactive"];
    const showSilentTurns = parsed["showSilentTurns"];
    const result: Preferences = { ...DEFAULT_PREFERENCES };
    if (theme === "light" || theme === "dark" || theme === "system") result.theme = theme;
    if (typeof enterToSend === "boolean") result.enterToSend = enterToSend;
    if (typeof notifyOnProactive === "boolean") result.notifyOnProactive = notifyOnProactive;
    if (typeof showSilentTurns === "boolean") result.showSilentTurns = showSilentTurns;
    result.mutedBots = parseMutedBots(parsed["mutedBots"]) ?? [];
    return result;
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

export function toProfile(owner: OwnerRecord): Profile {
  return {
    displayName: owner.displayName,
    avatar: owner.avatar,
    preferences: parsePreferences(owner.preferencesJson),
    createdAt: owner.createdAt,
    ...(owner.passwordHash === "" ? { passwordless: true as const } : {}),
  };
}

export function clientIp(request: FastifyRequest, trustProxy: boolean): string {
  if (!trustProxy) return request.socket.remoteAddress ?? request.ip;
  return request.ip;
}

export function isSecure(request: FastifyRequest): boolean {
  return request.protocol === "https";
}

export function headerMap(request: FastifyRequest): Record<string, unknown> {
  return request.headers as Record<string, unknown>;
}

export function cookieHeader(request: FastifyRequest): string | undefined {
  const value = request.headers.cookie;
  return typeof value === "string" ? value : undefined;
}

export function remoteAddressOf(request: FastifyRequest): string | undefined {
  return request.socket.remoteAddress ?? request.ip;
}

export function hostOf(request: FastifyRequest): string | undefined {
  const host = request.headers.host;
  return typeof host === "string" ? host : undefined;
}

export function originOf(request: FastifyRequest): string | undefined {
  const origin = request.headers.origin;
  return typeof origin === "string" ? origin : undefined;
}

export function providerIdOf(raw: string): ProviderId {
  if (isProviderId(raw)) return raw;
  throw new HttpError(404, "not_found", `未知服务：${raw}`);
}

export function parseBusyMode(value: unknown, fallback: BusyInputMode): BusyInputMode {
  if (value === undefined) return fallback;
  if (value === "steer" || value === "queue" || value === "interrupt") return value;
  throw new HttpError(400, "validation", "忙时输入模式无效", {
    busyMode: "请选择 插话、排队 或 打断",
  });
}

export function parseQuietHours(value: unknown): QuietHours | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    throw new HttpError(400, "validation", "免打扰时段无效", { quietHours: "格式无效" });
  }
  const start = value["start"];
  const end = value["end"];
  if (typeof start !== "string" || typeof end !== "string" || !HH_MM.test(start) || !HH_MM.test(end)) {
    throw new HttpError(400, "validation", "免打扰时段无效", { quietHours: "请使用 HH:MM 格式" });
  }
  return { start, end };
}

/** null/undefined = follow PIBOT_CONTEXT_BUDGET; 0 = the model's full window. */
export function parseContextBudgetTokens(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    (value > 0 && value < MIN_CONTEXT_BUDGET_TOKENS)
  ) {
    throw new HttpError(400, "validation", "上下文长度无效", {
      contextBudgetTokens: `请填 0（完整窗口）或不小于 ${MIN_CONTEXT_BUDGET_TOKENS} 的整数`,
    });
  }
  return value;
}

/** null/undefined = follow ModelSettings.thinkingLevel. */
export function parseBotThinkingLevel(value: unknown): ThinkingLevelSetting | null {
  if (value === undefined || value === null) return null;
  if (!isThinkingLevel(value)) {
    throw new HttpError(400, "validation", "思考程度无效", { thinkingLevel: "请选择思考程度" });
  }
  return value;
}

export const CAPABILITY_KEYS: readonly (keyof BotCapabilities)[] = ["web", "image", "shell", "mcp", "memory"];

export async function validateMachineBinding(deps: HttpDeps, machineId: string): Promise<void> {
  const host = deps.store.hosts?.get(machineId);
  if (host === undefined) throw new HttpError(400, "bad_request", "找不到这台工作电脑");
  if (posix.isAbsolute(host.dir)) return;
  if (deps.ssh === undefined) throw new HttpError(400, "bad_request", "请先在设置里测试这台电脑的连接");
  const result = await deps.ssh.test(machineId, false);
  if (!result.ok) throw new HttpError(400, "bad_request", result.message);
}

/** Accepts a partial capability map; unknown keys are rejected, missing keys are left to the caller's merge. */
export function parseCapabilities(value: unknown): Partial<BotCapabilities> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new HttpError(400, "validation", "能力设置无效", { capabilities: "格式无效" });
  }
  const out: Partial<BotCapabilities> = {};
  for (const [key, flag] of Object.entries(value)) {
    if (!(CAPABILITY_KEYS as readonly string[]).includes(key) || typeof flag !== "boolean") {
      throw new HttpError(400, "validation", "能力设置无效", { capabilities: `未知或无效的能力：${key}` });
    }
    out[key as keyof BotCapabilities] = flag;
  }
  return out;
}

export function parseTheme(value: unknown): ThemePreference | undefined {
  if (value === undefined) return undefined;
  if (value === "light" || value === "dark" || value === "system") return value;
  throw new HttpError(400, "validation", "外观设置无效", { theme: "请选择浅色、深色或跟随系统" });
}

const KEPT_BACKUPS = 5;

/** Archives under dataDir/backups, newest first (names carry a sortable timestamp). */
export function listBackups(dataDir: string): BackupInfo[] {
  const dir = join(dataDir, "backups");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /^pibot-\d{8}-\d{6}\.tgz$/.test(name))
    .sort()
    .reverse()
    .map((name) => {
      const st = statSync(join(dir, name));
      return { path: join(dir, name), sizeBytes: st.size, createdAt: st.mtimeMs };
    });
}

export function dailyBackupOn(store: AppStoreLike): boolean {
  const raw = store.settings.get(SETTINGS_BACKUP);
  return isRecord(raw) && raw["daily"] === true;
}

/** Snapshot into dataDir/backups (owner-only file), keeping the newest KEPT_BACKUPS. */
export function createBackup(deps: HttpDeps, backup: (archivePath: string) => void): BackupInfo {
  const dir = join(deps.dataDir, "backups");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(dir)) {
    if (name.endsWith(".partial")) rmSync(join(dir, name), { force: true });
  }
  const stamp = new Date(deps.now()).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  const archivePath = join(dir, `pibot-${stamp}.tgz`);
  const partial = `${archivePath}.partial`; // not matched by listBackups: a killed backup never counts
  try {
    backup(partial);
    chmodSync(partial, 0o600);
    renameSync(partial, archivePath);
  } catch (error) {
    rmSync(partial, { force: true });
    throw new HttpError(500, "backup_failed", `备份失败：${error instanceof Error ? error.message : String(error)}`);
  }
  for (const old of listBackups(deps.dataDir).slice(KEPT_BACKUPS)) rmSync(old.path, { force: true });
  const created = listBackups(deps.dataDir).find((entry) => entry.path === archivePath);
  if (created === undefined) throw new HttpError(500, "backup_failed", "备份文件没有生成");
  return created;
}

export function dataInfo(dataDir: string, workspaceDir: string): Omit<DataInfo, "dailyBackup" | "version"> {
  let sizeBytes = 0;
  let sessionFiles = 0;
  if (!existsSync(dataDir)) {
    return { dataDir, workspaceDir, sizeBytes: 0, sessionFiles: 0 };
  }
  const root = realpathSync(dataDir);
  // The owner's own files (often a mounted project) are listed as their own row, not pibot's usage.
  const workspace = existsSync(workspaceDir) ? realpathSync(workspaceDir) : undefined;
  const walk = (path: string): void => {
    let st: Stats;
    try {
      st = lstatSync(path);
    } catch {
      return; // removed while we looked (a job, the browser): skip it rather than fail the page
    }
    if (st.isDirectory()) {
      if (path === workspace && path !== root) return;
      let names: string[] = [];
      try { names = readdirSync(path); } catch { return; }
      for (const name of names) walk(join(path, name));
      return;
    }
    sizeBytes += st.size;
  };
  walk(root);
  const sessions = join(dataDir, "sessions");
  if (existsSync(sessions)) {
    sessionFiles = readdirSync(sessions).filter((name) => name.endsWith(".jsonl")).length;
  }
  const lastBackup = listBackups(dataDir)[0];
  return { dataDir, workspaceDir, sizeBytes, sessionFiles, ...(lastBackup !== undefined ? { lastBackup } : {}) };
}

export function readSecurity(store: AppStoreLike): SecuritySettings {
  const raw = store.settings.get(SETTINGS_SECURITY);
  if (!isRecord(raw)) return { ...DEFAULT_SECURITY, dangerousCommands: [...DEFAULT_SECURITY.dangerousCommands] };
  const commands = raw["dangerousCommands"];
  const timeout = raw["approvalTimeoutSec"];
  const dangerousCommands = Array.isArray(commands)
    ? commands.filter((entry): entry is string => typeof entry === "string")
    : [...DEFAULT_SECURITY.dangerousCommands];
  const approvalTimeoutSec =
    typeof timeout === "number" && Number.isFinite(timeout)
      ? Math.min(3600, Math.max(30, Math.trunc(timeout)))
      : DEFAULT_SECURITY.approvalTimeoutSec;
  const runs = raw["unattendedDailyRuns"];
  const unattendedDailyRuns =
    typeof runs === "number" && Number.isFinite(runs)
      ? Math.min(1000, Math.max(1, Math.trunc(runs)))
      : DEFAULT_SECURITY.unattendedDailyRuns;
  // A short-lived build saved the same switch as commandApproval: ask / dangerous / auto.
  const legacy = { ask: "every", dangerous: "dangerous", auto: "off" } as const;
  const stored = raw["approvalMode"];
  const old = raw["commandApproval"];
  const approvalMode =
    APPROVAL_MODES.find((entry) => entry === stored) ??
    (old === "ask" || old === "dangerous" || old === "auto" ? legacy[old] : DEFAULT_SECURITY.approvalMode);
  return { approvalMode, dangerousCommands, approvalTimeoutSec, unattendedDailyRuns };
}

/** Zone the host process started with, captured before any override is applied. */
export const SYSTEM_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

export function isValidTimezone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** Apply the stored zone to this process (Node re-reads TZ on assignment). Call once at boot. */
export function applyStoredTimezone(store: AppStoreLike): void {
  const raw = store.settings.get(SETTINGS_TIMEZONE);
  if (typeof raw === "string" && isValidTimezone(raw)) process.env["TZ"] = raw;
}

export function readTimezone(store: AppStoreLike): TimezoneSettings {
  const raw = store.settings.get(SETTINGS_TIMEZONE);
  const custom = typeof raw === "string" && isValidTimezone(raw);
  return {
    timezone: custom ? raw : SYSTEM_TIMEZONE,
    systemTimezone: SYSTEM_TIMEZONE,
    custom,
    serverTime: Date.now(),
  };
}

export function readModelSettings(store: AppStoreLike): ModelSettings {
  return parseModelSettings(store.settings.get(SETTINGS_MODELS));
}

/** The model new bots get: the owner's pick in 模型与密钥, else the server's built-in default. */
export function effectiveDefaultModel(deps: HttpDeps): string {
  return readModelSettings(deps.store).defaultModel ?? deps.defaultModel;
}

/**
 * Model for a bot created without one: the owner's default. In the offline demo before any key
 * (where 管家 runs on the demo model as well) that cannot run, so the bot starts on the demo model and
 * the first key save promotes it with the rest.
 */
export function newBotModel(deps: HttpDeps): string {
  const preferred = effectiveDefaultModel(deps);
  const models = enabledModels(deps);
  if (models.some((model) => model.id === preferred)) return preferred;
  return models.find((model) => isFakeModel(model.id))?.id ?? preferred;
}

/** Models a bot may switch to: ready providers' models that the owner left enabled. */
export function enabledModels(deps: HttpDeps): ModelOption[] {
  const settings = readModelSettings(deps.store);
  return deps.listModels().filter((model) => isModelEnabled(settings, model));
}

export function providerExtras(
  store: AppStoreLike,
  id: ProviderId,
): { baseUrl?: string; model?: string; modelInfo?: ProviderModelInfo; engine?: SearchEngine } {
  const raw = store.settings.get(`provider:${id}`);
  if (!isRecord(raw)) return {};
  const baseUrl = raw["baseUrl"];
  const model = raw["model"];
  const modelInfo = providerModelInfoOf(raw["modelInfo"]);
  const engine = raw["engine"];
  return {
    ...(typeof baseUrl === "string" ? { baseUrl } : {}),
    ...(typeof model === "string" ? { model } : {}),
    ...(modelInfo === undefined ? {} : { modelInfo }),
    ...(engine === "tavily" || engine === "brave" || engine === "searxng" ? { engine } : {}),
  };
}

export function providerModelInfoOf(value: unknown): ProviderModelInfo | undefined {
  if (!isRecord(value) || typeof value["id"] !== "string" || typeof value["name"] !== "string" || typeof value["reasoning"] !== "boolean") {
    return undefined;
  }
  const positiveInt = (input: unknown): number | undefined =>
    typeof input === "number" && Number.isFinite(input) && input > 0 ? Math.trunc(input) : undefined;
  const contextWindow = positiveInt(value["contextWindow"]);
  const maxTokens = positiveInt(value["maxTokens"]);
  const maxReasoningTokens = positiveInt(value["maxReasoningTokens"]);
  return {
    id: value["id"],
    name: value["name"],
    reasoning: value["reasoning"],
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(maxReasoningTokens === undefined ? {} : { maxReasoningTokens }),
  };
}

export function toProviderView(id: ProviderId, deps: HttpDeps): ProviderView {
  const key = deps.secrets.getApiKey(id);
  const hint = deps.secrets.hint(id);
  const extras = providerExtras(deps.store, id);
  const meta = providerMeta(id);
  return {
    id,
    kind: meta.kind,
    name: meta.name,
    group: meta.group,
    ready: providerIsReady(id, { ...(key !== undefined ? { apiKey: key } : {}), ...extras }),
    ...(meta.keyUrl !== undefined ? { keyUrl: meta.keyUrl } : {}),
    apiKeySet: key !== undefined,
    apiKeyFromEnv: deps.secrets.isFromEnv(id),
    ...(hint !== undefined ? { apiKeyHint: hint } : {}),
    ...extras,
  };
}

function isFakeModel(model: string): boolean {
  return model.startsWith("fake/");
}

function providerOfModel(model: string): ProviderId | undefined {
  const slash = model.indexOf("/");
  const provider = slash <= 0 ? "deepseek" : model.slice(0, slash);
  return isProviderId(provider) ? provider : undefined;
}

/**
 * After a key is saved, bots on a demo model move to the default once it can run. When the
 * default cannot run (a newcomer filled in the provider they have, not the one pibot defaults
 * to), that provider's first model becomes the default and the bots still on the old one follow,
 * so they can chat right away. A default that already runs is never replaced.
 */
export async function promoteBotsAfterKeySave(deps: HttpDeps, providerId: ProviderId): Promise<void> {
  const apiKey = deps.secrets.getApiKey(providerId);
  if (apiKey === undefined) return;
  // Sessions keep pi's credentials in memory. Refresh them even when the bot already uses this
  // provider: replacing a saved key must take effect on the next turn without a restart.
  for (const bot of deps.store.bots.list()) {
    try {
      await deps.pool.get(bot.id)?.session.setProviderApiKey?.(providerId, apiKey);
    } catch (error) {
      // The secret is already persisted. A session that cannot accept a live refresh will pick it
      // up when rebuilt; it must not turn a successful settings save into a reported failure.
      console.warn(`[pibot] live credential refresh failed for ${bot.id}: ${describeError(error)}`);
    }
  }
  const previous = effectiveDefaultModel(deps);
  const usable = enabledModels(deps);
  let defaultModel = previous;
  if (!usable.some((model) => model.id === previous)) {
    const first = usable.find((model) => model.provider === providerId);
    if (first === undefined) return;
    const settings = readModelSettings(deps.store);
    deps.store.settings.set(SETTINGS_MODELS, { ...settings, defaultModel: first.id });
    defaultModel = first.id;
  } else if (isFakeModel(previous) || providerOfModel(previous) !== providerId) {
    return;
  }

  for (const bot of deps.store.bots.list()) {
    if (!isFakeModel(bot.model) && bot.model !== previous) continue;
    if (bot.model === defaultModel) continue;
    const updated = deps.store.bots.update(bot.id, { model: defaultModel, updatedAt: deps.now() });
    if (updated === undefined) continue;
    const runtime = deps.pool.get(bot.id);
    if (runtime?.session.setModel !== undefined) {
      try {
        await runtime.session.setModel(updated.model);
      } catch (error) {
        // The persisted model is still correct; the next turn/session rebuild will retry it.
        console.warn(`[pibot] live model promotion failed for ${bot.id}: ${describeError(error)}`);
      }
    }
    deps.broadcast({ type: "bot.update", bot: toBotView(updated, deps.pool.get(bot.id)) });
  }
}

/** Revoke a cleared provider key from every already-created pi runtime. */
export async function revokeBotsAfterKeyClear(deps: HttpDeps, providerId: ProviderId): Promise<void> {
  for (const bot of deps.store.bots.list()) {
    await deps.pool.get(bot.id)?.session.removeProviderApiKey?.(providerId);
  }
}

export function toBotView(bot: BotConfigView, runtime: BotRuntimeLike | undefined) {
  const busy = runtime?.busyState() ?? { running: false, activeJobs: 0, compacting: false };
  return {
    id: bot.id,
    name: bot.name,
    avatar: bot.avatar,
    state: (busy.running ? "running" : "idle") as "running" | "idle",
    activeJobs: busy.activeJobs,
  };
}

export function toSessionView(row: AuthSessionRecord, currentId: string | undefined): AuthSessionView {
  return {
    id: row.id,
    label: row.label,
    current: currentId !== undefined && row.id === currentId,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
    expiresAt: row.expiresAt,
    ...(row.ip !== null ? { ip: row.ip } : {}),
  };
}

export function archiveBotSession(dataDir: string, botId: string, now: number): string | undefined {
  const src = join(dataDir, "sessions", `${botId}.jsonl`);
  if (!existsSync(src)) return undefined;
  const destDir = join(dataDir, "archive");
  mkdirSync(destDir, { recursive: true });
  const dest = join(destDir, `${botId}-${now}.jsonl`);
  renameSync(src, dest);
  return dest;
}

export async function resetBotConversation(deps: HttpDeps, botId: string): Promise<void> {
  const bot = deps.store.bots.get(botId);
  if (bot === undefined) {
    throw new HttpError(404, "not_found", `未找到机器人：${botId}`);
  }
  const runtime = deps.pool.get(botId);
  if (runtime?.busyState().running === true) {
    throw new HttpError(409, "conflict", "机器人正在运行，请先停止后再开始新对话");
  }
  if (runtime !== undefined) {
    await deps.pool.dispose(botId);
  }
  archiveBotSession(deps.dataDir, botId, deps.now());
  await deps.pool.getOrCreate(botId);
  deps.broadcast({ type: "chat.reset", botId });
}

export async function applyPersonaChange(deps: HttpDeps, botId: string): Promise<void> {
  const runtime = deps.pool.get(botId);
  if (runtime === undefined) return;
  if (runtime.busyState().running) {
    deps.pendingRestart.add(botId);
    return;
  }
  await rebuildBotSession(deps.pool, botId);
}

export function daysAgoDate(days: number, now: number): string {
  const date = new Date(now);
  date.setDate(date.getDate() - (days - 1));
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function mediaFilePath(dataDir: string, file: string): string {
  if (file.includes("..") || file.includes("/") || file.includes("\\") || file === "") {
    throw new HttpError(400, "validation", "无效的文件名");
  }
  const dir = resolve(join(dataDir, "media"));
  const full = resolve(join(dir, file));
  if (!full.startsWith(dir + sep) && full !== dir) {
    throw new HttpError(400, "validation", "无效的文件名");
  }
  return full;
}

export function attachmentToImage(dataDir: string, attachment: Attachment): PromptImage {
  const file = basename(attachment.url);
  const full = mediaFilePath(dataDir, file);
  if (!existsSync(full)) {
    throw new HttpError(400, "validation", `找不到附件：${file}`);
  }
  const data = readFileSync(full);
  const mimeType = attachment.mimeType ?? mediaTypeOf(file).mimeType;
  return { type: "image", data: data.toString("base64"), mimeType };
}

/** `bytes=a-b`, `bytes=a-` or `bytes=-n` against a file of `size` bytes; undefined = unsatisfiable. */
export function parseByteRange(header: string, size: number): { start: number; end: number } | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (match === null || size === 0) return undefined;
  const [, rawStart = "", rawEnd = ""] = match;
  if (rawStart === "" && rawEnd === "") return undefined;
  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (suffix === 0) return undefined;
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(rawStart);
  const end = rawEnd === "" ? size - 1 : Math.min(Number(rawEnd), size - 1);
  if (start >= size || end < start) return undefined;
  return { start, end };
}
