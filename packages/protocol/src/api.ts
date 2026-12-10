/**
 * pibot HTTP API (server <-> web) for everything that is not live chat:
 * sign-in, owner profile, settings, bot management, usage.
 * Live chat stays on the WebSocket protocol in ./index.ts.
 *
 * Conventions
 * - Base path: API_BASE ("/api/v1"). JSON bodies, `content-type: application/json`.
 * - Errors: non-2xx status with body `ApiError`. `message` is Chinese and safe to show.
 * - Auth: a browser holds the `pibot_session` cookie (HttpOnly, SameSite=Lax, Secure on HTTPS).
 *   Every cookie-authenticated request that is not GET/HEAD must send the header
 *   CSRF_HEADER with the csrfToken from AuthState/LoginResult.
 *   Scripts use `Authorization: Bearer <api token>` and need no CSRF header.
 * - The WebSocket handshake accepts the same cookie, or `?token=<api token>` for scripts.
 * - Single owner (one account). Every stored row still carries user_id for later multi-user.
 * - Secrets (password, API keys, api tokens) are never returned after they are set.
 *
 * Auth design re-implemented from the idea in open-duet docs/AUTH.md (Apache-2.0); no code copied.
 */

import type { AttachmentKind, BotId, JobView, MessageId, RoomId, SubagentActivityView, WakeupView } from "./index.js";

export const API_BASE = "/api/v1";
export const BRANDING_PATH = "/branding";
export const TRANSCRIBE_PATH = "/transcribe";
/** GET: BrowserScreenView. */
export const BROWSER_SCREEN_PATH = "/browser/screen";
/** WebSocket carrying the browser screen's VNC stream (binary); input only while a hand-over is open. */
export const BROWSER_SCREEN_VNC_PATH = "/browser/screen/vnc";
/** The web page that shows the browser screen. */
export const BROWSER_SCREEN_PAGE = "/browser";

/** GET: the latest frame a helper run saw (image bytes). `v` is HelperScreenView.frame, so each frame is its own URL. */
export function subagentScreenPath(runId: string, revision: number): string {
  return `/subagents/${encodeURIComponent(runId)}/screen?v=${String(revision)}`;
}
export const CSRF_HEADER = "x-pibot-csrf";
export const SESSION_COOKIE = "pibot_session";
/** Default minimum owner password length when MIN_PASSWORD_LENGTH env var is unset. */
export const MIN_PASSWORD_LENGTH = 10;
export const DEFAULT_BRAND_NAME = "BadBot";
export const DEFAULT_BRAND_DESCRIPTION = "一个运行在你自己的机器上的持久化 AI 助手，数据和模型设置由你掌控。";

export const BRANDING_LOGO_FILES = [
  "icon.svg",
  "icon-192.png",
  "icon-512.png",
  "icon-maskable-512.png",
  "apple-touch-icon.png",
] as const;
export type BrandingLogoFile = (typeof BRANDING_LOGO_FILES)[number];

export interface BrandingLogos {
  svg: string;
  icon192: string;
  icon512: string;
  maskable512: string;
  appleTouchIcon: string;
}

/** GET /branding — callable without a session. */
export interface BrandingInfo {
  name: string;
  shortName: string;
  description: string;
  minPasswordLength: number;
  logos: BrandingLogos;
}

export interface BrowserScreenView {
  /** False when the server has no screen (not Linux, Xvfb or x11vnc missing, or the browser has not started). */
  available: boolean;
  reason?: string;
  /** The open hand-over, if any: while it is open the screen takes the owner's mouse and keyboard. */
  handover?: { handoverId: string; botId?: string; instruction: string };
  /** The browser helper running now, if any: the same view the subagent.activity event carries. */
  activity?: SubagentActivityView;
}

export interface ApiError {
  /** machine code, e.g. "unauthorized", "csrf", "setup_forbidden", "validation", "not_found", "conflict" */
  code: string;
  /** Chinese, user-visible */
  message: string;
  /** optional per-field Chinese messages for forms */
  fields?: Record<string, string>;
}

// ───────── server health ─────────

/**
 * GET /healthz — outside API_BASE and without a session: the container healthcheck reads it, and
 * the app compares `version` with the build it loaded to offer a refresh after a deploy.
 * The route returns more counters than this; only the fields the app reads are typed.
 */
export interface HealthzResponse {
  ok: boolean;
  /** PIBOT_VERSION or the git commit the server runs; absent when unknown */
  version?: string;
}

// ───────── auth ─────────

/** GET /auth/state — callable without a session. */
export interface AuthState {
  /** no owner password exists yet */
  setupRequired: boolean;
  /** setup is only allowed from the server machine itself (loopback socket, no proxy headers) */
  setupAllowedHere: boolean;
  signedIn: boolean;
  /** whether the configured speech-to-text provider can accept browser recordings */
  dictation?: boolean;
  /** present when signedIn */
  csrfToken?: string;
  profile?: Profile;
  /** The owner came in through the local one-time link and has no password: sign in by running pibot again. */
  passwordless?: true;
}

/** POST /transcribe — transcription result for a browser or channel audio upload. */
export interface TranscribeResult {
  text: string;
}

/** POST /auth/setup — only when setupRequired && setupAllowedHere. Signs in on success. */
export interface SetupRequest {
  password: string;
  displayName?: string;
}

/** POST /auth/login. Wrong password -> 401 { code: "bad_password" }; enabled two-step verification with no code -> 401 { code: "totp_required" }; wrong code -> 401 { code: "bad_totp" }. Rate-limited: 429 { code: "rate_limited" }. */
export interface LoginRequest {
  password: string;
  /** Six-digit authenticator code when the owner has enabled two-step verification. */
  code?: string;
}

/** Result of setup and login. Also sets the session cookie. */
export interface LoginResult {
  csrfToken: string;
  profile: Profile;
}

/** POST /auth/logout -> 204. Revokes the current session and clears the cookie. */

/** POST /auth/password -> 204. Revokes every other browser session; api tokens keep working. */
export interface ChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
}

/** GET /auth/totp — current owner two-step verification state. */
export interface TotpStatus {
  enabled: boolean;
}

/** POST /auth/totp/enroll — begins enrollment; the secret is pending until confirmed. */
export interface TotpEnrollment {
  uri: string;
  secret: string;
  qrSvg: string;
}

/** POST /auth/totp/enable — confirms enrollment with the current password and code. */
export interface EnableTotpRequest {
  currentPassword: string;
  code: string;
}

/** POST /auth/totp/disable — disables two-step verification with the current password and code. */
export interface DisableTotpRequest {
  currentPassword: string;
  code: string;
}

// ───────── owner profile (个人中心) ─────────

export type ThemePreference = "light" | "dark" | "system";

export interface Preferences {
  theme: ThemePreference;
  /** Enter sends, Shift+Enter newline. false = Ctrl/Cmd+Enter sends. */
  enterToSend: boolean;
  /** browser notification when a bot speaks on its own (wakeup/job) while the tab is hidden */
  notifyOnProactive: boolean;
  /** show silent wakeup/job turns in the chat by default */
  showSilentTurns: boolean;
  /** bots whose proactive messages never raise a browser notification */
  mutedBots: BotId[];
}

export const DEFAULT_PREFERENCES: Preferences = {
  theme: "system",
  enterToSend: true,
  notifyOnProactive: true,
  showSilentTurns: false,
  mutedBots: [],
};

export interface Profile {
  displayName: string;
  /** a single emoji, or null to show the first character of displayName */
  avatar: string | null;
  preferences: Preferences;
  createdAt: number;
  /** Set while a local owner who came in through the one-time link has no password yet. */
  passwordless?: true;
}

/** GET /me -> Profile.  PATCH /me -> Profile. */
export interface UpdateProfileRequest {
  displayName?: string;
  avatar?: string | null;
  preferences?: Partial<Preferences>;
}

/** GET /me/sessions -> { sessions: AuthSessionView[] }.  DELETE /me/sessions/:id -> 204. */
export interface AuthSessionView {
  id: string;
  /** derived from User-Agent, e.g. "Chrome · macOS" */
  label: string;
  current: boolean;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  /** best-effort client IP at last use */
  ip?: string;
}

/** GET /me/tokens -> { tokens: ApiTokenView[] }.  DELETE /me/tokens/:id -> 204. */
export interface ApiTokenView {
  id: string;
  label: string;
  /** first characters only, e.g. "pbt_3f9a…" */
  prefix: string;
  createdAt: number;
  lastUsedAt?: number;
}

/** POST /me/tokens */
export interface CreateApiTokenRequest {
  label: string;
}
/** The full token appears exactly once, in this response. */
export interface CreateApiTokenResult {
  token: string;
  view: ApiTokenView;
}

// ───────── usage ─────────

/** GET /me/usage?days=30 (1..365). One row per (day, bot, model). Days are local server dates. */
export interface UsageRow {
  date: string; // "2026-10-28"
  botId: BotId;
  model: string;
  turns: number;
  images: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** Prompt-cache writes (Anthropic bills them above plain input); 0 for providers without them. */
  cacheWriteTokens: number;
  /** from pi-ai usage.cost.total when the model has pricing; otherwise 0 */
  costUsd: number;
}
export interface UsageReport {
  days: number;
  rows: UsageRow[];
}

// ───────── settings: providers / models ─────────

/**
 * Provider slots. Chat providers map 1:1 to pi-ai built-in providers, except
 * "custom" = any OpenAI-compatible /v1/chat/completions endpoint (Ollama, vLLM,
 * SiliconFlow, one-api ...) configured with baseUrl + model.
 * "image" = OpenAI-compatible /v1/images/generations endpoint (generate_image tool).
 * "search" = web search backend for the web_search tool (engine picks the API).
 * "transcribe" = OpenAI-compatible /v1/audio/transcriptions endpoint (speech in watch_video).
 */
/**
 * pibot's own provider slots. Chat providers are deliberately not listed here: they come from
 * pi's catalogue (core's chatProviderInfos()), and the contract only needs their ids, names and
 * models. Adding a provider is therefore a pi upgrade, not a pibot change.
 * "custom" is the one chat slot pibot owns: any OpenAI-compatible endpoint with baseUrl + model.
 * "image" = OpenAI-compatible /v1/images/generations endpoint (generate_image tool).
 * "search" = web search backend for the web_search tool (engine picks the API).
 * "transcribe" = OpenAI-compatible /v1/audio/transcriptions endpoint (speech in watch_video).
 */
export const ENDPOINT_PROVIDER_IDS = ["custom", "image", "search", "transcribe"] as const;
export type EndpointProviderId = (typeof ENDPOINT_PROVIDER_IDS)[number];
/** A chat provider id, e.g. "deepseek" or "kimi-coding"; open set, pi knows the members. */
export type ChatProviderId = string;
export type ProviderId = string;
export type ProviderKind = "chat" | "image" | "search" | "transcribe";
/** Section of the settings page a provider is listed under. */
export type ProviderGroup = "domestic" | "international" | "gateway" | "own";

/** web_search backends. searxng needs only baseUrl (self-hosted, no key). */
export type SearchEngine = "tavily" | "brave" | "searxng";

/** Capability data returned by an OpenAI-compatible provider's model catalogue. */
export interface ProviderModelInfo {
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow?: number;
  maxTokens?: number;
  maxReasoningTokens?: number;
}

export interface ProviderView {
  id: ProviderId;
  kind: ProviderKind;
  /** display name, e.g. "DeepSeek" / "Kimi (月之暗面)" / "自定义 (OpenAI 兼容)" / "生图服务" / "联网搜索" */
  name: string;
  /** settings section; the server also orders providers inside a group */
  group: ProviderGroup;
  apiKeySet: boolean;
  /** masked, e.g. "sk-…a1b2"; absent when no key */
  apiKeyHint?: string;
  /** true when the key comes from an environment variable (UI shows it read-only) */
  apiKeyFromEnv: boolean;
  /** "custom", "image", "transcribe" and searxng "search" use it; others ignore it */
  baseUrl?: string;
  /** default model for this provider ("custom": the model id sent to the endpoint) */
  model?: string;
  /** Last fetched metadata for the selected custom model, when the endpoint exposed it. */
  modelInfo?: ProviderModelInfo;
  /** only for kind "search" */
  engine?: SearchEngine;
  /** where to get a key, shown as a "获取密钥" link */
  keyUrl?: string;
  /** true when the provider has what it needs to be used (key, or baseUrl for custom/searxng) */
  ready: boolean;
}

/** PUT /settings/providers/:id -> ProviderView. apiKey: string sets, null clears, absent keeps. */
export interface UpdateProviderRequest {
  apiKey?: string | null;
  baseUrl?: string;
  model?: string;
  modelInfo?: ProviderModelInfo | null;
  engine?: SearchEngine;
}

/** POST /settings/providers/:id/test — one tiny real request with the stored key. */
export interface ProviderTestResult {
  ok: boolean;
  /** Chinese, e.g. "连接成功" or the translated error */
  message: string;
  latencyMs?: number;
  /** "custom" only: model ids the endpoint's /models lists, to pick from */
  models?: string[];
  /** "custom" only: capability metadata for the listed models, when available */
  modelDetails?: ProviderModelInfo[];
}

/** POST /settings/providers/:id/test body: unsaved values to try before saving (else the saved ones). */
export interface ProviderTestInput {
  apiKey?: string;
  baseUrl?: string;
  /** model to probe (a chat provider's ModelOption.id or bare id); "" on custom lists the catalogue */
  model?: string;
}

/**
 * GET /models -> { models: ModelOption[] } — chat models a bot may switch to: models of ready providers
 * that ModelSettings.enabledModels keeps. GET /models?all=1 lists every model of the ready providers
 * (the settings page, to pick which ones to enable).
 */
export interface ModelOption {
  /** value stored on a bot, "<provider>/<modelId>", e.g. "deepseek/deepseek-flash" */
  id: string;
  name: string;
  provider: ChatProviderId;
  /** the provider's display name, so a model list can group by it without another request */
  providerName: string;
  supportsImages: boolean;
  /** true when the model can think before answering */
  reasoning?: boolean;
  contextWindow?: number;
  /** USD per million tokens, when pi knows the price */
  cost?: { input: number; output: number };
}

// ───────── settings: security / data ─────────

/**
/**
 * When shell commands (bash, ssh, background jobs) wait for an approval card:
 * every = all of them plus write/edit, dangerous = only dangerousCommands matches, off = never.
 * MCP mutating tools follow the same switch. Commands that touch pibot's own secret files
 * ask in every and dangerous; off is the owner's explicit full access and skips them too.
 */
export type ApprovalMode = "every" | "dangerous" | "off";
export const APPROVAL_MODES: readonly ApprovalMode[] = ["every", "dangerous", "off"];

export interface SecuritySettings {
  approvalMode: ApprovalMode;
  /** commands that need an approval card in "dangerous" mode; substring or /regex/ entries */
  dangerousCommands: string[];
  /**
   * Unused since cards stopped timing out: an approval waits until the owner answers, writes
   * something else or stops the turn. Still read and saved (30..3600) so older clients keep working.
   */
  approvalTimeoutSec: number;
  /**
   * runs per bot per local day that nobody asked for: timed wakeups, external events (webhooks)
   * and messages from other bots (1..1000). Over the limit, wakeups wait until tomorrow,
   * webhooks get 429, ask_bot is refused, and the owner gets one notice per bot per day.
   * Job results of the bot's own work are never held back.
   */
  unattendedDailyRuns: number;
}

export const DEFAULT_SECURITY: SecuritySettings = {
  approvalMode: "dangerous",
  dangerousCommands: [
    "rm -rf",
    "sudo ",
    "git push",
    "git reset --hard",
    "git clean -",
    "chmod 777",
    "mkfs",
    "dd if=",
    "shutdown",
    "reboot",
    "kill -9",
    "docker rm",
    "/drop\\s+(table|database)/i",
    "/curl[^|]*\\|\\s*(ba|z)?sh/",
    "/\\bfind\\b[^|;&]*\\s-delete\\b/",
  ],
  approvalTimeoutSec: 300,
  unattendedDailyRuns: 50,
};

export interface DataInfo {
  dataDir: string;
  /** where bots read/write files and run commands (shell capability), default dataDir/workspace */
  workspaceDir: string;
  /** total bytes under dataDir */
  sizeBytes: number;
  sessionFiles: number;
  /** newest archive under dataDir/backups, made by POST /settings/backup or `pnpm admin backup` */
  lastBackup?: BackupInfo;
  /** back up once a day (PUT /settings/backup { daily }) */
  dailyBackup: boolean;
  /** PIBOT_VERSION or the git commit the server runs; absent when unknown */
  version?: string;
}

/** PUT /settings/backup */
export interface BackupSettingsRequest {
  daily: boolean;
}

/** POST /settings/backup -> BackupInfo. The archive stays on the server (it holds the keys). */
export interface BackupInfo {
  path: string;
  sizeBytes: number;
  createdAt: number;
}

/** A value the owner typed into a request_secret card; the value itself never leaves the server. */
export interface SavedSecret {
  name: string;
  /** the only site browser_secure_fill may type it into */
  site?: string;
}

/** GET /settings */
export interface SettingsView {
  providers: ProviderView[];
  security: SecuritySettings;
  data: DataInfo;
  /** DELETE /settings/secrets/:name forgets one */
  savedSecrets: SavedSecret[];
}

/** PUT /settings/security -> SecuritySettings */
export type UpdateSecurityRequest = Partial<SecuritySettings>;

// ───────── bots ─────────

export type BusyInputMode = "steer" | "queue" | "interrupt";

export interface QuietHours {
  /** "HH:MM", server local time; may wrap midnight (23:00 -> 08:00) */
  start: string;
  end: string;
}

export interface BotConfigView {
  id: BotId;
  name: string;
  /** single emoji or null */
  avatar: string | null;
  /** persona / extra system prompt text, appended to pibot's base prompt */
  persona: string;
  /** ModelOption.id */
  model: string;
  /**
   * Tokens of history pi may see before auto-compaction, overriding the server's
   * PIBOT_CONTEXT_BUDGET. 0 = the model's full window; null/absent = server default.
   * A change rebuilds an idle session, like a persona change.
   */
  contextBudgetTokens?: number | null;
  /**
   * Reasoning effort for this bot's own chats (direct and rooms), overriding ModelSettings.thinkingLevel.
   * null/absent = follow ModelSettings.thinkingLevel. Subagents keep ModelSettings.subagentThinkingLevel.
   * A change rebuilds an idle session, like a persona change.
   */
  thinkingLevel?: ThinkingLevelSetting | null;
  busyMode: BusyInputMode;
  /** wakeups that fall inside are deferred to the end of the window */
  quietHours: QuietHours | null;
  capabilities: BotCapabilities;
  /**
   * Where the shell capability works: HostView.id of a remote machine (SSH), or absent/null for this
   * server's workspace. Ignored when capabilities.shell is false.
   */
  machine?: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * What a bot may do besides talking. Off = the tools are not registered for that bot.
 * - web: web_search + web_fetch
 * - image: generate_image
 * - shell: read/write/edit/bash in the workspace (bash background=true runs a job) + ssh + check_job/stop_job;
 *   commands matching SecuritySettings.dangerousCommands need an approval card.
 *   With BotConfigView.machine set, read/write/edit/bash (and its background jobs) run on that machine
 *   over SSH, behind the same approval card.
 */
export interface BotCapabilities {
  web: boolean;
  image: boolean;
  shell: boolean;
  /** tools from configured MCP servers */
  mcp: boolean;
  /** memory + recall_memory and the memory snapshot in the prompt; off = the bot neither saves nor sees notes */
  memory: boolean;
}

export const DEFAULT_CAPABILITIES: BotCapabilities = { web: true, image: true, shell: true, mcp: true, memory: true };

/** GET /bots -> { bots: BotConfigView[] } */

/**
 * POST /bots -> BotConfigView (201).
 * id: lowercase [a-z0-9-], 1..32 chars, unique; 409 { code: "conflict" } when taken.
 */
export interface CreateBotRequest {
  id: BotId;
  name: string;
  avatar?: string | null;
  persona?: string;
  model?: string;
  /** null/absent = the server default; 0 = the model's full window; else an integer >= 32000 */
  contextBudgetTokens?: number | null;
  /** null/absent = follow ModelSettings.thinkingLevel; else one of THINKING_LEVELS */
  thinkingLevel?: ThinkingLevelSetting | null;
  busyMode?: BusyInputMode;
  quietHours?: QuietHours | null;
  capabilities?: Partial<BotCapabilities>;
  /** HostView.id or null (this server); unknown id -> 400 { code: "bad_request" } */
  machine?: string | null;
}

/**
 * PATCH /bots/:id -> BotConfigView.
 * Takes effect on the bot's next turn (a running turn is not interrupted); history is kept.
 */
export type UpdateBotRequest = Partial<Omit<CreateBotRequest, "id">>;

/**
 * DELETE /bots/:id -> 204. Refused with 409 when it is the last bot or the bot is running.
 * The conversation file is moved to dataDir/archive/, not deleted.
 */

/**
 * POST /bots/:id/reset -> 204. Starts a fresh conversation ("新对话"); the old one is archived.
 * Same operation as the WS request `chat.reset`.
 */

/** GET /bots/:id/export -> text/markdown attachment of the current conversation. */

// ───────── media upload ─────────

/**
 * POST /media (multipart/form-data, field "file") -> Attachment (see ./index.ts). Use the returned attachment
 * in `chat.send`. What it accepts and how large: uploadFileType() in ./index.ts.
 */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** Videos the bot can watch with watch_video; same cap as Telegram's bot download limit. */
export const MAX_VIDEO_UPLOAD_BYTES = 20 * 1024 * 1024;

// ───────── long-term memory (记忆) ─────────
// Design follows the handbook ch.17 / Hermes MEMORY.md+USER.md idea: small,
// bounded, frozen into the system prompt at session start; full history stays on disk.

/** "user" = facts/preferences about the owner, shared by every bot; "bot" = notes owned by one bot. */
export type MemoryScope = "user" | "bot";

/** Short prefix a note starts with ("[偏好] 回答简短"); groups notes in the snapshot and the 记忆 page. */
export const MEMORY_TAGS = ["偏好", "人物", "项目", "约定", "其他"] as const;

export type MemoryTag = (typeof MEMORY_TAGS)[number];

const MEMORY_TAG_PATTERN = /^\s*\[(偏好|人物|项目|约定|其他)\]\s*/;

function isMemoryTag(value: string | undefined): value is MemoryTag {
  return value !== undefined && (MEMORY_TAGS as readonly string[]).includes(value);
}

/** Tag and body of a note; an untagged note (or one with an unknown tag) is 其他 and keeps its text. */
export function splitMemoryTag(text: string): { tag: MemoryTag; text: string } {
  const match = MEMORY_TAG_PATTERN.exec(text);
  const tag = match?.[1];
  if (match === null || !isMemoryTag(tag)) return { tag: "其他", text: text.trim() };
  return { tag, text: text.slice(match[0].length).trim() };
}

/** Notes grouped by tag in the fixed MEMORY_TAGS order; empty groups are left out. */
export function groupMemoriesByTag<T extends { text: string }>(items: readonly T[]): Array<{ tag: MemoryTag; items: T[] }> {
  const groups = new Map<MemoryTag, T[]>();
  for (const item of items) {
    const { tag } = splitMemoryTag(item.text);
    groups.set(tag, [...(groups.get(tag) ?? []), item]);
  }
  return MEMORY_TAGS.flatMap((tag) => {
    const grouped = groups.get(tag);
    return grouped === undefined ? [] : [{ tag, items: grouped }];
  });
}

/**
 * "note" = a lasting fact or preference, injected every turn; "journal" = dated history,
 * of which only the latest few entries are injected.
 */
export type MemoryKind = "note" | "journal";

export interface MemoryView {
  id: string;
  scope: MemoryScope;
  /** null for scope "user" */
  botId: BotId | null;
  text: string;
  createdAt: number;
  updatedAt: number;
  kind: MemoryKind;
  /** Which assistant wrote a shared (scope "user") entry; null/absent for old rows and bot notes. */
  authorBotId?: BotId | null;
  /** A bot note's body (read on demand, not injected), in characters; absent when it has none. */
  bodyChars?: number;
}

/** Character budgets. A full scope refuses new entries until something is removed or shortened. */
export const MEMORY_USER_MAX_CHARS = 1500;
export const MEMORY_BOT_MAX_CHARS = 2500;
/** a single entry */
export const MEMORY_ENTRY_MAX_CHARS = 300;

/** GET /memories?botId=<id> -> user memories plus that bot's memories (all bots' when botId is absent). */
export interface MemoryListResult {
  memories: MemoryView[];
  usage: {
    userChars: number;
    userMax: number;
    /** per bot id */
    botChars: Record<BotId, number>;
    botMax: number;
  };
}

/** POST /memories -> MemoryView (201). 409 { code: "memory_full" } when over budget. */
export interface CreateMemoryRequest {
  scope: MemoryScope;
  /** required when scope is "bot" */
  botId?: BotId;
  text: string;
}

/** PATCH /memories/:id -> MemoryView.  DELETE /memories/:id -> 204. */
export interface UpdateMemoryRequest {
  text: string;
}

/**
 * POST /memories/batch -> 204. One notebook (关于你, or one bot's notes) saved from the 记忆 page in one
 * go: the notes the owner took out and the lines they added. 409 { code: "memory_full" } changes nothing.
 */
export interface SaveMemoryNotesRequest {
  scope: MemoryScope;
  /** required when scope is "bot" */
  botId?: BotId;
  /** ids of notes in this notebook */
  remove: string[];
  /** new notes, each "[标签] 内容" */
  add: string[];
}

/**
 * A bot note's body. GET /memories/:id/body -> NoteBody ("" when it has none);
 * PUT /memories/:id/body with NoteBody -> 204, a blank body removes it. Notes about the owner have none.
 */
export interface NoteBody {
  body: string;
}

// ───────── wakeups (提醒 / 定时检查) ─────────

/** GET /bots/:id/wakeups -> { wakeups: WakeupView[] } (pending only, soonest first). */
export interface WakeupListResult {
  wakeups: WakeupView[];
}

// ───────── library (资料库) ─────────

/** One file or link that showed up in a bot's current conversation. */
export interface LibraryItem {
  kind: AttachmentKind | "link";
  /** /api/v1/media/... for files, the raw http(s) URL for links */
  url: string;
  name?: string;
  /** what a generated picture was asked to show, so the library can find it by its content */
  prompt?: string;
  mimeType?: string;
  size?: number;
  messageId: MessageId;
  role: "user" | "assistant" | "system";
  createdAt: number;
}

/** GET /bots/:id/library -> newest first, one entry per URL. */
export interface LibraryListResult {
  items: LibraryItem[];
}

/**
 * POST /bots/:id/wakeups -> 201 WakeupView. Broadcasts wakeup.update.
 * `at` (local wall clock) or `in` (relative duration) is required; `every` is a
 * duration such as "1d"; `days` ("1-5", "6,7"; 1 = Monday) makes a daily repeat
 * on those weekdays and needs `at`. Same validation as update_routine create.
 */
export interface CreateWakeupRequest {
  note: string;
  name?: string;
  at?: string;
  in?: string;
  every?: string;
  days?: string;
  paused?: boolean;
}

/**
 * PATCH /bots/:id/wakeups/:wakeupId -> WakeupView. Broadcasts wakeup.update.
 * Send null for `every`/`days` to clear them. `at`/`in` reschedule the next run.
 */
export interface UpdateWakeupRequest {
  note?: string;
  name?: string;
  at?: string;
  in?: string;
  every?: string | null;
  days?: string | null;
  paused?: boolean;
}

/** DELETE /bots/:id/wakeups/:wakeupId -> 204. Broadcasts wakeup.update. */

/** POST /bots/:id/wakeups/:wakeupId/test -> 200 WakeupView. Injects the note now; does not move the next run. */

// ───────── external events (webhook) ─────────

/**
 * GET /bots/:id/hook -> HookView. The token itself is never returned again.
 * POST /bots/:id/hook -> 200 HookTokenResult (creates or rotates; shown once).
 * DELETE /bots/:id/hook -> 204 (disables the current token).
 */
/** One accepted webhook delivery, newest first on HookView.recent. */
export interface HookDelivery {
  at: number;
  source: string;
  /** First line of the body, truncated. */
  preview: string;
}

export interface HookView {
  configured: boolean;
  /** display prefix of the current token, e.g. "pbt_1a2b…" */
  prefix?: string;
  createdAt?: number;
  /** Last few accepted knocks; absent when the hook is off. */
  recent?: HookDelivery[];
}

export interface HookTokenResult {
  token: string;
  view: HookView;
}

/**
 * POST /hooks/:botId -> 202 { accepted: true }.
 * Auth: `Authorization: Bearer <token>` or `?token=<token>`, or GitHub-style
 * `X-Hub-Signature-256: sha256=<hex>` / `X-Pibot-Signature` HMAC of the raw body
 * using the same token as the secret. Body is JSON or text, at most 16 KB; a JSON
 * body without `text` is delivered as pretty JSON. Optional `X-Pibot-Source` names
 * the sender. Limited to 30 requests per minute per bot (429 beyond); delivery is
 * queued behind a busy turn.
 */
export interface HookAccepted {
  accepted: true;
}

// ───────── conversation search ─────────

/**
 * GET /search?q=<text>&botId=<id>&limit=20 -> SearchResult.
 * Full-text over all conversations (current and archived), no LLM involved.
 * Chinese works (bigram tokenizer). Newest first within equal relevance.
 */
export interface SearchHit {
  /** author bot for room hits; "" when a room hit was written by the human */
  botId: BotId;
  /** set when the hit is in a group chat transcript; the UI opens /rooms/<roomId> */
  roomId?: RoomId;
  /** present when the hit is in the current conversation, so the UI can jump to it */
  messageId?: MessageId;
  role: "user" | "assistant";
  /** plain text, about 120 chars around the match */
  snippet: string;
  /** [start, end) character ranges inside snippet to highlight */
  highlights: Array<[number, number]>;
  createdAt: number;
  /** true when the hit is in an archived (reset) conversation */
  archived: boolean;
}
export interface SearchResult {
  query: string;
  hits: SearchHit[];
}

// ───────── group chats (rooms) ─────────

/**
 * A group chat. The owner picks who answers: an @mention wakes that member; a message with no @
 * and @所有人 give every member a turn (admin first, NO_REPLY allowed). Silence is a first-class
 * answer. Bots @ each other to hand work over. Relay cap: at most
 * 2 × members bot turns per human message, then the room pauses (RoomView.paused) until the
 * human writes again.
 * Each member uses the same session as its private chat; the room transcript is shared.
 * A member's normal reply lands in the room; message_user sends to the private chat,
 * message_room sends to a group from a private (or other) turn.
 */
export interface RoomConfigView {
  id: RoomId;
  name: string;
  /** single emoji or null */
  avatar: string | null;
  /** 2..8 bots, order = display order */
  memberIds: BotId[];
  /** must be one of memberIds */
  adminId: BotId;
  /** extra instructions every member sees in this room */
  topic: string;
  createdAt: number;
  updatedAt: number;
}

/** GET /rooms -> { rooms: RoomConfigView[] } */

/** POST /rooms -> RoomConfigView (201). id: same rules as bot ids. */
export interface CreateRoomRequest {
  id: RoomId;
  name: string;
  avatar?: string | null;
  memberIds: BotId[];
  adminId: BotId;
  topic?: string;
}

/** PATCH /rooms/:id -> RoomConfigView. */
export type UpdateRoomRequest = Partial<Omit<CreateRoomRequest, "id">>;

/** DELETE /rooms/:id -> 204 (transcript archived). POST /rooms/:id/reset -> 204 (new conversation). */

// ───────── jobs ─────────

/** GET /bots/:id/jobs -> { jobs: JobView[] } newest first, last 50 (running ones always included). */
export interface JobListResult {
  jobs: JobView[];
}
/** GET /jobs/:id/log?tail=200 -> text/plain, last N lines of the job log. */

// ───────── skills ─────────

/**
 * Skills bots wrote for themselves under `<workspace>/skills/<name>/SKILL.md`, then the builtin
 * skills pibot ships. A workspace skill hides a builtin of the same name, as it does for the bots.
 * GET /skills -> SkillListResult (workspace skills by name, then builtins by name).
 * DELETE /skills/:name -> 204 (404 when unknown or builtin).
 * Bots pick up added or removed skills after their current turn.
 */
export interface SkillView {
  name: string;
  description: string;
  /** SKILL.md path relative to its skills directory */
  path: string;
  updatedAt: number;
  /** Shipped with pibot: read-only, cannot be deleted. */
  builtin?: true;
}
export interface SkillListResult {
  skills: SkillView[];
}

/** One skill with its body, for the settings view: list rows stay cheap, opening a row pays for it. */
export interface SkillDetailResult extends SkillView {
  body: string;
}

// ───────── timezone ─────────

/**
 * GET /settings/timezone -> TimezoneSettings; PUT /settings/timezone (UpdateTimezoneRequest) -> TimezoneSettings.
 * The server's clock zone decides how "2026-10-30 09:00" reminders, quiet hours and weekday repeats are read.
 */
export interface TimezoneSettings {
  /** IANA name currently in effect, e.g. "Asia/Shanghai" */
  timezone: string;
  /** zone the host started with; what null falls back to */
  systemTimezone: string;
  /** true when the owner picked a zone, false when following the host */
  custom: boolean;
  /** server epoch ms, so the UI can show the current time in that zone */
  serverTime: number;
}

/** timezone: IANA name, or null to follow the host again */
export interface UpdateTimezoneRequest {
  timezone: string | null;
}

// ───────── model fallback ─────────

/**
 * GET /settings/models -> ModelSettings; PUT /settings/models (Partial<ModelSettings>) -> ModelSettings.
 * When a turn fails with an auth / rate-limit / 5xx / network error on the bot's model, the turn is retried
 * once on fallbackModel (if set, ready, and different) and a `model.fallback` event is emitted.
 * The bot's configured model is not changed; turns within 10 minutes after the fallback succeeds
 * go straight to fallbackModel (except after content moderation, or once an API key is saved).
 */
export interface ModelSettings {
  /**
   * Model for new bots, "<provider>/<model>" from GET /models; null = the server's built-in default.
   * Changing it also moves the bots that were on the previous default; bots set to another model keep theirs.
   */
  defaultModel: string | null;
  /**
   * Per chat provider, the model ids (ModelOption.id) offered when switching a bot's model.
   * A provider that is absent has all its models enabled.
   * PUT merges per provider; a provider set to null goes back to "all enabled".
   */
  enabledModels: Record<string, string[]>;
  /** "<provider>/<model>" id from GET /models, or null = no fallback */
  fallbackModel: string | null;
  /**
   * Reasoning effort for every bot (the parent chat). Models without reasoning ignore it (pi clamps per model).
   * A change rebuilds idle sessions, like a persona change.
   */
  thinkingLevel: ThinkingLevelSetting;
  /**
   * Reasoning effort for subagents only. Parent chats keep thinkingLevel.
   * Default high: a helper thinks harder than the parent chat. No per-call override.
   */
  subagentThinkingLevel: ThinkingLevelSetting;
  /**
   * System default context budget in tokens for all bots (unless a bot overrides it).
   * null = follow server default (PIBOT_CONTEXT_BUDGET / 128,000); 0 = full model window; >= 32,000 = token cap.
   */
  contextBudgetTokens: number | null;
}
export const THINKING_LEVELS = ["off", "low", "medium", "high", "max"] as const;
export type ThinkingLevelSetting = (typeof THINKING_LEVELS)[number];
export const DEFAULT_MODEL_SETTINGS: ModelSettings = {
  defaultModel: null,
  enabledModels: {},
  fallbackModel: null,
  thinkingLevel: "medium",
  subagentThinkingLevel: "high",
  contextBudgetTokens: null,
};

/** PUT /settings/models body. */
export type UpdateModelSettingsRequest = Partial<Omit<ModelSettings, "enabledModels">> & {
  enabledModels?: Record<string, string[] | null>;
};

/** Whether a model is offered for switching under ModelSettings.enabledModels. */
export function isModelEnabled(settings: Pick<ModelSettings, "enabledModels">, model: Pick<ModelOption, "id" | "provider">): boolean {
  const enabled = settings.enabledModels[model.provider];
  return enabled === undefined || enabled.includes(model.id);
}

/** Reads stored model settings, dropping anything malformed. */
export function parseModelSettings(raw: unknown): ModelSettings {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ...DEFAULT_MODEL_SETTINGS, enabledModels: {} };
  const record = raw as Record<string, unknown>;
  const text = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value : null);
  const enabledModels: Record<string, string[]> = {};
  const rawEnabled = record["enabledModels"];
  if (typeof rawEnabled === "object" && rawEnabled !== null && !Array.isArray(rawEnabled)) {
    for (const [provider, ids] of Object.entries(rawEnabled as Record<string, unknown>)) {
      if (provider === "" || !Array.isArray(ids)) continue;
      enabledModels[provider] = ids.filter((id): id is string => typeof id === "string");
    }
  }
  const thinkingLevel = record["thinkingLevel"];
  const subagentThinkingLevel = record["subagentThinkingLevel"];
  const rawBudget = record["contextBudgetTokens"];
  const contextBudgetTokens =
    typeof rawBudget === "number" && (rawBudget === 0 || rawBudget >= 32_000)
      ? rawBudget
      : null;
  return {
    defaultModel: text(record["defaultModel"]),
    enabledModels,
    fallbackModel: text(record["fallbackModel"]),
    thinkingLevel: isThinkingLevel(thinkingLevel) ? thinkingLevel : DEFAULT_MODEL_SETTINGS.thinkingLevel,
    subagentThinkingLevel: isThinkingLevel(subagentThinkingLevel)
      ? subagentThinkingLevel
      : DEFAULT_MODEL_SETTINGS.subagentThinkingLevel,
    contextBudgetTokens,
  };
}

export function isThinkingLevel(value: unknown): value is ThinkingLevelSetting {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

// ───────── web push ─────────

/**
 * GET /push/config -> PushConfig. VAPID keys are generated on first start and kept in secrets.json.
 * POST /push/subscriptions (PushSubscriptionRequest) -> 204, idempotent by endpoint.
 * DELETE /push/subscriptions (PushUnsubscribeRequest) -> 204.
 * DELETE /push/subscriptions/:id -> 204 (404 when unknown) — removes another device from settings.
 * GET /push/subscriptions -> { subscriptions: PushSubscriptionView[] }.
 * POST /push/test -> 204, sends a test notification to every subscription (410/404 endpoints are dropped).
 * The server pushes when a bot speaks proactively (wakeup / job origin) or asks for approval
 * and the owner has no live WebSocket connection, honouring Preferences.notifyOnProactive.
 */
export interface PushConfig {
  /** VAPID public key, base64url — pass to pushManager.subscribe({ applicationServerKey }) */
  publicKey: string;
}
export interface PushSubscriptionRequest {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  /** device label shown in settings, e.g. "iPhone Safari"; server derives one from User-Agent when absent */
  label?: string;
}
export interface PushUnsubscribeRequest {
  endpoint: string;
}
export interface PushSubscriptionView {
  /** stable id = first 16 hex chars of sha256(endpoint); the browser can compute it to mark "此设备" */
  id: string;
  label: string;
  createdAt: number;
  lastSuccessAt: number | null;
}
/** JSON payload the service worker receives in the `push` event. */
export interface PushPayload {
  title: string;
  body: string;
  /** in-app path to open on click, e.g. /chat/main */
  url: string;
  /** collapses repeated notifications of the same kind */
  tag?: string;
}

// ───────── channels (Telegram, 飞书) ─────────

/**
 * The one person a channel answers. Set only by redeeming a pairing code from a private chat, so a
 * stranger who messages the bot changes nothing on the settings page.
 */
export interface ChannelOwner {
  /** Telegram private chat id / 飞书 p2p chat id */
  id: string;
  /** Telegram: "名字 (@username)"; 飞书 events carry no name, so null */
  label: string | null;
}

/**
 * A one-time code the owner sends to the bot to become its owner. Lives in server memory only,
 * expires after 10 minutes or 5 wrong codes, and replaces the previous owner when redeemed.
 */
export interface ChannelPairing {
  /** 6 characters, uppercase, without 0/O/1/I */
  code: string;
  /** epoch ms */
  expiresAt: number;
}

/**
 * GET /channels/telegram -> TelegramChannelView; PUT /channels/telegram (UpdateTelegramChannelRequest) -> view.
 * Long-polling (no public URL needed). Only the owner's private chat is answered; it gets the replies and
 * proactive messages of `botId`, whose conversation is the same session as the web UI (origin "telegram").
 * PUT with a non-empty token checks it with getMe first (400 with the reason when Telegram refuses it), then
 * saves it, turns the channel on, binds the first bot when none is bound, and starts pairing when there is no owner.
 * Pairing: open https://t.me/<botUsername>?start=<code>, or send "/start <code>" or the bare code.
 */
export interface TelegramChannelView {
  enabled: boolean;
  /** a bot token is stored (never returned) */
  configured: boolean;
  /** pibot bot that talks on Telegram */
  botId: BotId | null;
  /** @username of the Telegram bot, known once the token is checked */
  botUsername: string | null;
  owner: ChannelOwner | null;
  pairing: ChannelPairing | null;
  status: "off" | "connecting" | "connected" | "error";
  error?: string;
}
export interface UpdateTelegramChannelRequest {
  enabled?: boolean;
  /** "" disconnects: clears the token and turns the channel off; the owner is kept */
  token?: string;
  botId?: BotId | null;
  pairing?: "start" | "cancel";
}

/**
 * GET /channels/feishu -> FeishuChannelView; PUT /channels/feishu (UpdateFeishuChannelRequest) -> view.
 * PUT with credentials needs App ID + Secret (stored ones count) and checks them for a
 * tenant_access_token first (400 with the reason), then behaves like Telegram's connect. Pairing: send the code
 * in a direct chat with the app. A different App ID drops the owner (its chat ids belong to the old app).
 */
export interface FeishuChannelView {
  enabled: boolean;
  /** App ID and App Secret are both stored. */
  configured: boolean;
  botId: BotId | null;
  owner: ChannelOwner | null;
  pairing: ChannelPairing | null;
  status: "off" | "connecting" | "connected" | "error";
  /** Epoch milliseconds of the most recent im.message.receive_v1 event, or null after startup/connect. */
  lastEventAt: number | null;
  error?: string;
}
export interface UpdateFeishuChannelRequest {
  enabled?: boolean;
  /** "" or null disconnects: clears both credentials and turns the channel off */
  appId?: string | null;
  appSecret?: string;
  botId?: BotId | null;
  pairing?: "start" | "cancel";
}

// ───────── MCP servers ─────────

/**
 * Model Context Protocol servers (stdio, plus streamable HTTP when url is set, or SSE when the url
 * path ends in /sse).
 * GET /mcp/servers -> { servers: McpServerView[] }
 * POST /mcp/servers (McpServerInput) -> McpServerView (201); PUT /mcp/servers/:name (McpServerInput) -> view;
 * DELETE /mcp/servers/:name -> 204; POST /mcp/servers/:name/restart -> view.
 * Tools are exposed to bots with capabilities.mcp as `mcp__<server>__<tool>`;
 * tools the server does not mark readOnlyHint go through the same approval card as dangerous shell commands
 * unless McpServerInput.trusted is true.
 */
export interface McpServerInput {
  /** [a-z0-9-]{1,32}, unique */
  name: string;
  /** stdio: executable + args, run in the workspace dir */
  command?: string;
  args?: string[];
  /**
   * stdio: extra env. url: request headers (Authorization, an API key header).
   * Values are stored in secrets.json and never returned. On update these are merged
   * into the stored values: a key left out, or sent empty, keeps what is stored.
   */
  env?: Record<string, string>;
  /** On update: the env keys the owner removed, the only way a stored value is dropped. */
  removeEnv?: string[];
  /** streamable HTTP endpoint instead of command */
  url?: string;
  enabled: boolean;
  /** skip approval for this server's mutating tools */
  trusted?: boolean;
  /**
   * Allow-list of the server's tool names exposed to bots (keeps prompts small).
   * Empty = every tool the server lists. Omitted = every tool on create, the current list on update.
   */
  tools?: string[];
}
export interface McpServerView {
  name: string;
  command: string | null;
  args: string[];
  /** env (or, for a url server, header) keys only; values never leave the server */
  envKeys: string[];
  url: string | null;
  enabled: boolean;
  trusted: boolean;
  status: "stopped" | "starting" | "ready" | "error";
  error?: string;
  /** every tool the server lists (exposed or not) */
  tools: Array<{ name: string; description: string; readOnly: boolean }>;
  /** McpServerInput.tools; null = all tools are exposed */
  toolFilter?: string[] | null;
}

/**
 * Ready-made MCP servers the settings page can add in one click.
 * GET /mcp/presets -> { presets: McpPreset[] }. Adding one = POST /mcp/servers with preset.input
 * (the user may rename it); the server does not treat preset-created servers specially.
 */
export interface McpPreset {
  /** stable id, e.g. "browser" */
  id: string;
  /** Chinese, e.g. "浏览器" */
  name: string;
  /** Chinese one-liner shown on the card */
  description: string;
  input: McpServerInput;
  /** Chinese setup hint shown when the added server is not ready (e.g. how to install Chromium) */
  setupHint?: string;
}

// ───────── remote machines (SSH) ─────────

/**
 * Machines a bot can work on over SSH (system OpenSSH, key auth for every connection).
 * pibot owns one ed25519 key pair, created on first use under dataDir; the owner adds its public key
 * to the machine's ~/.ssh/authorized_keys, or gives the login password once and pibot adds it itself.
 * A host may instead carry its own pasted private key.
 * Host keys are pinned on first connect (trust on first use) in pibot's own known_hosts.
 *
 * GET    /hosts                 -> HostListResponse
 * POST   /hosts (HostInput)     -> HostView (201); 409 { code: "conflict" } when the id is taken
 * PUT    /hosts/:id (HostInput) -> HostView (id in the body is ignored)
 * DELETE /hosts/:id             -> 204; 409 { code: "conflict" } while a bot uses it (BotConfigView.machine)
 *                                  or another machine goes through it (HostView.via)
 * POST   /hosts/:id/test (HostTestRequest) -> HostTestResult (always 200; ok=false carries the reason)
 */
export interface HostInput {
  /** [a-z0-9-]{1,32}, unique */
  id: string;
  /** Chinese display name, e.g. "阿里云服务器" */
  name: string;
  /** hostname or IP */
  host: string;
  /** default 22 */
  port?: number;
  user: string;
  /** working directory on the machine; default "~". Resolved to an absolute path by a successful test. */
  dir?: string;
  /** OpenSSH/PEM private key for this host only; omitted = keep the stored one (or use pibot's key); "" = remove it */
  privateKey?: string;
  /** login password, used once to add pibot's public key to the machine (then pibot's key is used); never stored */
  password?: string;
  /**
   * HostView.id of the machine to go through (a jump host / bastion), which must connect directly
   * itself; null or "" = connect directly. Omitted on update = keep.
   */
  via?: string | null;
}
export interface HostView {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  /** as entered, or the absolute path after a successful test */
  dir: string;
  /** a pasted private key is stored for this host (the key itself never leaves the server) */
  hasOwnKey: boolean;
  /** "unknown" until the first test or use */
  status: "unknown" | "ok" | "error";
  /** Chinese one-line reason when status is "error" */
  error?: string;
  /** pinned host key, e.g. "SHA256:…" */
  fingerprint?: string;
  lastCheckedAt?: number;
  /** reached through this machine (HostView.id) */
  via?: string;
  /** what the machine has, looked at by the last successful connection test (or its first use) */
  profile?: HostProfile;
}
/** Seen through the login shell, so tools installed with Homebrew or into ~/.local/bin count. */
export interface HostProfile {
  /** e.g. "macOS 15.5", "Ubuntu 24.04.2 LTS" */
  os: string;
  /** e.g. "arm64", "x86_64" */
  arch: string;
  /** an NVIDIA GPU, or the Apple chip of a Mac, e.g. "NVIDIA GeForce RTX 4090", "Apple M3 Pro" */
  gpu?: string;
  /** common command-line tools found, e.g. ["git", "docker", "node", "python3"] */
  tools: string[];
  /** coding agents found: true = logged in, false = installed but not logged in; absent = not installed */
  claude?: boolean;
  codex?: boolean;
  /** free space in the working directory, bytes */
  freeBytes?: number;
}
export interface HostListResponse {
  hosts: HostView[];
  /** pibot's public key, one line ("ssh-ed25519 AAAA… pibot") */
  publicKey: string;
}
export interface HostTestRequest {
  /** forget the pinned host key first (after the machine was reinstalled) */
  resetHostKey?: boolean;
}
export interface HostTestResult {
  ok: boolean;
  /** Chinese, e.g. "连接成功" / "认证失败：服务器上还没有加入 BadBot 的公钥" */
  message: string;
  host: HostView;
}
