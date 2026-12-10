/**
 * pibot WebSocket protocol (server <-> web). Single source of truth.
 * Transport: one WebSocket at `/ws`, JSON text frames, one message per frame.
 * Both server and web import it: open an issue before changing it (see CONTRIBUTING.md).
 */

import { MAX_UPLOAD_BYTES, MAX_VIDEO_UPLOAD_BYTES } from "./api.js";

// ───────── shared ─────────

export type BotId = string;
export type MessageId = string;
/** Position in transcript/room order, including entries sharing a millisecond. */
export interface HistoryCursor {
  createdAt: number;
  id: MessageId;
}
/** Numeric timestamps remain accepted for older clients and time-range lookups. */
export type HistoryBefore = number | HistoryCursor;
export type JobId = string;
export type ApprovalId = string;
/** ask_user card; same id as the tool call */
export type AskId = string;
/** request_secret card; same id as the tool call */
export type SecretRequestId = string;
/** A browser helper handing the browser to the owner for a step it cannot do. */
export type HandoverId = string;
/** group chat id; same charset as BotId */
export type RoomId = string;

/** How the UI should render a tool call (hermes tool-render-class idea). */
export type ToolClass =
  | "deliverable" // file edits/writes: grouped into one folded "改了 N 个文件" line, diff on expand
  | "card" // generate_image, ask_user: own card UI, never folded
  | "silent" // todo/schedule bookkeeping: not rendered
  | "activity"; // read/grep/bash/...: folded into a "N steps" group

export type TurnState = "idle" | "running" | "waiting_approval";

/**
 * What the bot is doing right now, derived by the server from agent events
 * (costs no tokens). Drives the avatar animation and the one-line status
 * under the bot name ("正在运行 bash: pnpm test"). null = idle.
 */
export interface BotActivity {
  kind: "received" | "thinking" | "replying" | "tool" | "waiting_approval" | "waiting_input" | "waiting_bot" | "compacting";
  /** received = the message reached the bot's queue, before the model starts. Chinese one-liner, e.g. "已收到" / "思考中" / "正在回复" / "正在运行 bash: pnpm test" / "等待你确认" / "等你选择" / "正在等 Bob 回复" / "正在压缩上下文" */
  label: string;
  /** set when this activity belongs to the bot's turn in a group chat, not its private chat */
  roomId?: RoomId;
  /** epoch ms when this activity started */
  since: number;
}

/**
 * One helper run's live state, for every role: a consumer picks the roles it knows and ignores the rest,
 * so a new role needs no protocol or UI change. Sent when the helper starts, at each step, when its
 * screen changes ("screen": a new frame, the same step), and when it ends.
 */
export interface SubagentActivityView {
  /** One helper run; a bot can run several at once. */
  id: string;
  botId: BotId;
  /** A role file's `name` (browser, desktop, general, researcher, writer, …). */
  role: string;
  state: "started" | "step" | "screen" | "finished";
  /** One Chinese sentence: what the helper is doing now. */
  step?: string;
  /** Set by the server only, e.g. "付款页" or "登录页"; the UI shows it as given and never guesses one. */
  notice?: string;
  /** The screen the helper works on, for a helper that works on one. */
  screen?: HelperScreenView;
  at: number;
}

/** The server's browser, as a HelperScreenView id. */
export const BROWSER_SCREEN_ID = "browser";

/**
 * A screen a helper works on, for the owner to watch: the server's browser, or one computer's desktop.
 * The helper keeps a frame of what it saw after each step; a screen that also streams live names its stream.
 */
export interface HelperScreenView {
  /** BROWSER_SCREEN_ID, or `host:<id>` for a computer's desktop. */
  id: string;
  /** What the owner calls it: 浏览器, or the computer's name. */
  name: string;
  /** Revision of the helper's latest frame (subagentScreenPath); absent until it has one. */
  frame?: number;
  /** API path of the screen's live VNC WebSocket, when it has one (the browser on a Linux screen). */
  stream?: string;
}

/** One step of the bot's working plan (update_plan tool). `id` is stable across merge updates. */
export interface PlanItem {
  id: string;
  text: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
}

/** How full the bot's model context is. */
export interface ContextUsageView {
  /** estimated tokens in context; null right after compaction until the next reply */
  tokens: number | null;
  contextWindow: number;
  /** 0..100, null when tokens is null */
  percent: number | null;
}

/** A scheduled routine ("定时任务"), created by the bot's update_routine tool. */
export interface WakeupView {
  id: string;
  botId: BotId;
  /** next due time, epoch ms */
  at: number;
  /** saved prompt (what the child should do), Chinese, user-visible */
  note: string;
  /** short label; default is the first 20 characters of note */
  name?: string;
  /** repeat interval in ms for recurring routines */
  repeatMs?: number;
  /** weekday repeat set, 1 = Monday ... 7 = Sunday */
  days?: number[];
  /** paused by the owner: still listed, never fires until resumed */
  paused?: boolean;
  /** last successful fire, epoch ms */
  lastFiredAt?: number;
  /** last delivery failure; cleared on the next successful fire */
  lastError?: string;
  /** when lastError was set, epoch ms */
  lastErrorAt?: number;
  /** clipped result of the last child run */
  lastResult?: string;
  createdAt: number;
}

export type AttachmentKind = "image" | "video" | "audio" | "file";

export function isAttachmentKind(value: unknown): value is AttachmentKind {
  return value === "image" || value === "video" || value === "audio" || value === "file";
}

export interface Attachment {
  kind: AttachmentKind;
  url: string; // served by the server, e.g. /media/<id>.png
  name?: string;
  mimeType?: string;
  /** bytes; set for files the bot attached with attach_file */
  size?: number;
  /** set on a picture generate_image made */
  generated?: GeneratedImage;
}

export interface GeneratedImage {
  /** the generate_image call that made it, so its card shows exactly its own pictures */
  toolCallId: string;
  prompt: string;
  /** image model id sent to the service; absent when the service used its own default */
  model?: string;
}

/** attach_file limit; also Telegram's Bot API upload limit. */
export const MAX_ATTACH_FILE_BYTES = 50 * 1024 * 1024;

type FileType = { kind: AttachmentKind; mimeType: string };
type UploadCategory = "image" | "video" | "audio" | "document" | "data" | "code" | "archive" | "executable";

const TEXT = "text/plain; charset=utf-8";
const BINARY = "application/octet-stream";
const file = (mimeType: string): FileType => ({ kind: "file", mimeType });

/**
 * Every file type a chat upload accepts, by category: the composer's check, the POST /media gate, the type
 * GET /media serves a file with and the bot's "is this text" check all read this one table. The name's
 * extension decides, never the MIME type the browser claims. Anything unlisted (svg, iso, no extension, ...)
 * is refused on upload and served as a plain download when a bot attaches it.
 * Archives and executables are only stored for the bot to read: nothing unpacks or runs them, they are
 * written without an execute bit, and executables are served as application/octet-stream downloads.
 * Code and markup (html included) are served as text/plain, so an uploaded page never renders.
 */
const UPLOAD_FILE_TYPES: Record<UploadCategory, Record<string, FileType>> = {
  image: {
    ".png": { kind: "image", mimeType: "image/png" },
    ".jpg": { kind: "image", mimeType: "image/jpeg" },
    ".jpeg": { kind: "image", mimeType: "image/jpeg" },
    ".webp": { kind: "image", mimeType: "image/webp" },
    ".gif": { kind: "image", mimeType: "image/gif" },
    ".bmp": { kind: "image", mimeType: "image/bmp" },
    ".ico": { kind: "image", mimeType: "image/x-icon" },
  },
  video: {
    ".mp4": { kind: "video", mimeType: "video/mp4" },
    ".m4v": { kind: "video", mimeType: "video/mp4" },
    ".webm": { kind: "video", mimeType: "video/webm" },
    ".mov": { kind: "video", mimeType: "video/quicktime" },
    ".avi": { kind: "video", mimeType: "video/x-msvideo" },
    ".mkv": { kind: "video", mimeType: "video/x-matroska" },
  },
  audio: {
    ".mp3": { kind: "audio", mimeType: "audio/mpeg" },
    ".m4a": { kind: "audio", mimeType: "audio/mp4" },
    ".wav": { kind: "audio", mimeType: "audio/wav" },
    ".ogg": { kind: "audio", mimeType: "audio/ogg" },
    ".flac": { kind: "audio", mimeType: "audio/flac" },
    ".aac": { kind: "audio", mimeType: "audio/aac" },
    ".opus": { kind: "audio", mimeType: "audio/opus" },
  },
  document: {
    ".pdf": file("application/pdf"),
    ".doc": file("application/msword"),
    ".docx": file("application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
    ".xls": file("application/vnd.ms-excel"),
    ".xlsx": file("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
    ".ppt": file("application/vnd.ms-powerpoint"),
    ".pptx": file("application/vnd.openxmlformats-officedocument.presentationml.presentation"),
    ".odt": file("application/vnd.oasis.opendocument.text"),
    ".ods": file("application/vnd.oasis.opendocument.spreadsheet"),
    ".odp": file("application/vnd.oasis.opendocument.presentation"),
    ".rtf": file("application/rtf"),
    ".epub": file("application/epub+zip"),
    ".txt": file(TEXT),
    ".md": file("text/markdown; charset=utf-8"),
    ".markdown": file("text/markdown; charset=utf-8"),
  },
  data: {
    ".csv": file("text/csv; charset=utf-8"),
    ".tsv": file("text/tab-separated-values; charset=utf-8"),
    ".json": file("application/json; charset=utf-8"),
    ".jsonl": file("application/json; charset=utf-8"),
    ".ipynb": file("application/json; charset=utf-8"),
    ".xml": file("text/xml; charset=utf-8"),
    ".yaml": file(TEXT),
    ".yml": file(TEXT),
    ".toml": file(TEXT),
    ".ini": file(TEXT),
    ".cfg": file(TEXT),
    ".conf": file(TEXT),
    ".properties": file(TEXT),
    ".env": file(TEXT),
    ".sql": file(TEXT),
    ".log": file(TEXT),
  },
  code: {
    ".ts": file(TEXT),
    ".tsx": file(TEXT),
    ".js": file(TEXT),
    ".jsx": file(TEXT),
    ".mjs": file(TEXT),
    ".cjs": file(TEXT),
    ".vue": file(TEXT),
    ".svelte": file(TEXT),
    ".py": file(TEXT),
    ".go": file(TEXT),
    ".rs": file(TEXT),
    ".java": file(TEXT),
    ".kt": file(TEXT),
    ".kts": file(TEXT),
    ".scala": file(TEXT),
    ".c": file(TEXT),
    ".h": file(TEXT),
    ".cpp": file(TEXT),
    ".hpp": file(TEXT),
    ".cs": file(TEXT),
    ".php": file(TEXT),
    ".rb": file(TEXT),
    ".swift": file(TEXT),
    ".dart": file(TEXT),
    ".lua": file(TEXT),
    ".pl": file(TEXT),
    ".r": file(TEXT),
    ".sh": file(TEXT),
    ".bash": file(TEXT),
    ".zsh": file(TEXT),
    ".bat": file(TEXT),
    ".cmd": file(TEXT),
    ".ps1": file(TEXT),
    ".html": file(TEXT),
    ".htm": file(TEXT),
    ".css": file("text/css; charset=utf-8"),
    ".scss": file(TEXT),
    ".less": file(TEXT),
    ".diff": file(TEXT),
    ".patch": file(TEXT),
  },
  archive: {
    ".zip": file("application/zip"),
    ".tar": file("application/x-tar"),
    ".gz": file("application/gzip"),
    ".tgz": file("application/gzip"),
    ".bz2": file("application/x-bzip2"),
    ".tbz2": file("application/x-bzip2"),
    ".xz": file("application/x-xz"),
    ".txz": file("application/x-xz"),
    ".7z": file("application/x-7z-compressed"),
    ".rar": file("application/vnd.rar"),
    ".zst": file("application/zstd"),
  },
  executable: {
    ".exe": file(BINARY),
    ".msi": file(BINARY),
    ".dll": file(BINARY),
    ".dmg": file(BINARY),
    ".pkg": file(BINARY),
    ".deb": file(BINARY),
    ".rpm": file(BINARY),
    ".apk": file(BINARY),
    ".ipa": file(BINARY),
    ".appimage": file(BINARY),
    ".jar": file(BINARY),
    ".so": file(BINARY),
    ".dylib": file(BINARY),
    ".wasm": file(BINARY),
  },
};

const MEDIA_TYPES = new Map<string, FileType>(
  Object.values(UPLOAD_FILE_TYPES).flatMap((types) => Object.entries(types)),
);

/** ".tar.gz" -> ".gz"; "" when the name has no dot. */
function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot >= 0 ? fileName.slice(dot).toLowerCase() : "";
}

export interface UploadFileType extends FileType {
  /** lower-case extension from the table; the server stores the upload as <random id><extension> */
  extension: string;
  /** size cap: MAX_VIDEO_UPLOAD_BYTES for a video, MAX_UPLOAD_BYTES for anything else */
  maxBytes: number;
}

/**
 * What a chat upload with this name becomes, or undefined when it is refused: an empty name, "." or "..",
 * a path (a slash or backslash), a NUL character, or an extension not in the table.
 */
export function uploadFileType(fileName: string): UploadFileType | undefined {
  if (typeof fileName !== "string") return undefined;
  const trimmed = fileName.trim();
  if (trimmed === "" || trimmed === "." || trimmed === "..") return undefined;
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) return undefined;
  const extension = extensionOf(trimmed);
  const type = MEDIA_TYPES.get(extension);
  if (type === undefined) return undefined;
  return { ...type, extension, maxBytes: type.kind === "video" ? MAX_VIDEO_UPLOAD_BYTES : MAX_UPLOAD_BYTES };
}

/** The refusal the composer and the server both show for an upload over its cap (docs/troubleshooting.md quotes it). */
export function uploadTooLargeText(type: UploadFileType): string {
  return type.kind === "video" ? "视频不能超过 20 MB" : "文件不能超过 10 MB";
}

export function isSupportedUploadFile(fileName: string): boolean {
  return uploadFileType(fileName) !== undefined;
}

/** UTF-8 text the bot can be shown inline (text/*, JSON). Office files are zips even when their type says "xml". */
export function isTextMimeType(mimeType: string): boolean {
  return mimeType.startsWith("text/") || mimeType.startsWith("application/json");
}

/**
 * Kind and MIME type from a file name's extension, for uploads and for files a bot attaches alike.
 * Anything unlisted (svg, iso, ...) is a plain download so the server never renders active content inline.
 */
export function mediaTypeOf(fileName: string): { kind: AttachmentKind; mimeType: string } {
  return MEDIA_TYPES.get(extensionOf(fileName)) ?? { kind: "file", mimeType: BINARY };
}

/** The only reactions the owner can send, in picker order. */
export const REACTION_EMOJIS = ["👍", "❤️", "😂", "😮", "😢", "🙏"] as const;
export type ReactionEmoji = (typeof REACTION_EMOJIS)[number];

/** One emoji on a message, as the UI shows it. */
export interface MessageReaction {
  emoji: string;
  count: number;
  /** the owner (this installation) has this reaction on the message */
  mine: boolean;
}

export interface ChatMessage {
  id: MessageId;
  /**
   * Direct chat: the bot of the conversation.
   * Group chat (roomId set): the speaking bot for assistant messages, "" for the human and room notices.
   */
  botId: BotId;
  /** set on group-chat messages */
  roomId?: RoomId;
  role: "user" | "assistant" | "system";
  text: string;
  /** assistant reasoning text; only the debug view shows it */
  thinking?: string;
  attachments?: Attachment[];
  /** "wakeup" / "job" messages come from the bot's own scheduler, not the human. */
  origin?: "human" | "wakeup" | "job" | "bot" | "telegram" | "feishu";
  /** origin "bot": the bot that asked/answered, so the UI can name the other bot */
  fromBotId?: BotId;
  /** echo of chat.send's clientId on the user message, so the UI can replace its optimistic copy */
  clientId?: string;
  /** All client sends represented by a merged steer; includes clientId. */
  clientIds?: string[];
  /** ID used while streaming, persisted alongside the transcript entry ID. */
  liveId?: MessageId;
  /**
   * Only on user messages sent while the bot was busy: "queued" = waiting in the
   * inbox for the next safe point (after the current tool, before the next model
   * call); "delivered" = the model has seen it. Absent = delivered normally.
   */
  delivery?: "queued" | "delivered";
  createdAt: number; // epoch ms
  /** owner reactions, merged in when the history is read */
  reactions?: MessageReaction[];
}

export interface ToolCallView {
  id: string;
  botId: BotId;
  /** set when the call happened inside a group chat */
  roomId?: RoomId;
  messageId: MessageId; // assistant message the call belongs to
  name: string;
  class: ToolClass;
  /** one-line human summary, e.g. "bash: pnpm test" — never the raw args blob */
  summary: string;
  /** model-written one-liner for this step, e.g. "跑一遍测试"; UI falls back to a fixed phrase when absent */
  intent?: string;
  status: "running" | "ok" | "error" | "cancelled";
  /** generate_image only: how many pictures it asked for and their shape ("9:16"), so they hold their place */
  pictures?: { count: number; aspect: string };
  /** truncated output for the expanded view */
  output?: string;
  startedAt: number;
  endedAt?: number;
}

/**
 * - "shell": bash/ssh with background=true, on this server or a remote machine
 * - "agent": run_subagent with background=true (in-process helper, result arrives as a job follow-up)
 */
export type JobKind = "shell" | "agent";
export interface JobView {
  id: JobId;
  botId: BotId;
  /** set when the job was started from a group chat; its result lands back in that room */
  roomId?: RoomId;
  kind: JobKind;
  title: string;
  /** HostView.name when the job runs on a remote machine over SSH; absent = this server */
  machine?: string;
  status: "running" | "succeeded" | "failed" | "cancelled" | "unknown";
  progress?: string; // latest one-line progress
  /** Tokens a coding agent reported so far; absent until one of them says */
  usage?: JobUsage;
  startedAt: number;
  endedAt?: number;
  /** Full command line of a shell job; absent for agent jobs. */
  command?: string;
  /** True when a foreground command moved itself to the background (steer or timeout hand-off). */
  handedOff?: true;
}

/**
 * The pipe a shell command ends with when that pipe prints only once the command exits
 * (`cmd | tail`), so a background job's log stays empty the whole run. Core refuses such
 * background commands; the web explains the silence of older ones.
 */
export function bufferedPipeEnd(command: string): string | undefined {
  return /\|\s*(tail|head|grep)\b[^|]*$/.exec(command.trim())?.[1];
}

/** Accumulated token counts reported by a coding agent, never counted twice. */
export interface JobUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Live state of a group chat (config lives in api.ts RoomConfigView). */
export interface RoomView {
  id: RoomId;
  name: string;
  avatar?: string | null;
  memberIds: BotId[];
  adminId: BotId;
  /** members whose turns are running, oldest first; empty when quiet */
  speakingBotIds: BotId[];
  /** members waiting to speak, in order */
  queue: BotId[];
  /** relay cap reached; resumes when the human sends a message */
  paused: boolean;
  lastMessageAt?: number;
}

export interface BotView {
  id: BotId;
  name: string;
  /** single emoji or null (see api.ts BotConfigView) */
  avatar?: string | null;
  state: TurnState;
  activeJobs: number;
  nextWakeupAt?: number;
  /** current activity; null/absent when idle */
  activity?: BotActivity | null;
  context?: ContextUsageView;
  /** last time the direct chat changed (ms); the sidebar lists recent chats first */
  lastMessageAt?: number;
}

/** Sidebar line for one conversation: botId for a direct chat, roomId for a group. */
export interface ChatPreview {
  botId?: BotId;
  roomId?: RoomId;
  /** first non-empty line of the last message, time stamp removed, at most 120 characters */
  text: string;
  at: number;
}

// ───────── client -> server requests ─────────

export type ClientRequest =
  | { type: "bots.list" }
  | { type: "chat.history"; botId: BotId; before?: HistoryBefore; limit?: number }
  /** last message of every chat and room, for the sidebar before any history is loaded */
  | { type: "chat.previews" }
  /** Server decides: idle -> prompt, busy -> steer (see core/policy/router.ts). */
  | {
      type: "chat.send";
      botId: BotId;
      text: string;
      /** client-generated id echoed back on the user ChatMessage (optimistic-append dedupe) */
      clientId?: string;
      /** images uploaded first via POST /api/v1/media */
      attachments?: Attachment[];
    }
  /** Stop the bot's current turn (AbortController). Pending tools get a "cancelled" result. */
  | { type: "chat.abort"; botId: BotId }
  /** Start a fresh conversation ("新对话"); the old one is archived. Refused while running. */
  | { type: "chat.reset"; botId: BotId }
  /** Summarise older context (pi compaction). When running, compacts at the next step boundary without aborting. Refused while already compacting. */
  | { type: "chat.compact"; botId: BotId }
  | { type: "job.stop"; jobId: JobId }
  // group chats: room.send routes to @mentioned members, else every member (admin first)
  | { type: "rooms.list" }
  | { type: "room.history"; roomId: RoomId; before?: HistoryBefore; limit?: number }
  | { type: "room.send"; roomId: RoomId; text: string; clientId?: string; attachments?: Attachment[] }
  /** stop the current speaker and clear the room queue */
  | { type: "room.abort"; roomId: RoomId }
  /** allow-chat: allow, and stop asking this bot until its chat is reset or the server restarts */
  | { type: "approval.respond"; approvalId: ApprovalId; decision: "allow" | "allow-chat" | "deny" }
  /** Answer an ask_user card: an option, or the owner's own text. */
  | { type: "ask.respond"; askId: AskId; answer: string }
  /** Answer a request_secret card: provide the secret value (masked input) or cancel. */
  | { type: "secret.respond"; secretId: SecretRequestId; value?: string; decision?: "provided" | "cancelled" }
  /** The owner takes the browser's mouse and keyboard. */
  | { type: "browser.take" }
  /** The owner finished the step on the browser screen ("returned"), or will not do it ("cancelled"). */
  | { type: "browser.handover.respond"; handoverId: HandoverId; decision: "returned" | "cancelled" }
  /** Toggle the owner's reaction on a message; sending the same emoji again removes it. */
  | { type: "message.react"; botId?: BotId; roomId?: RoomId; messageId: MessageId; emoji: ReactionEmoji };

/**
 * Built-in pibot tool names and how the UI renders them (ToolClass):
 * - "update_plan": silent (rendered through plan.update as a checklist)
 * - "memory": activity — summary like "记住：叫我老陈" / "忘掉：…" / "更新记忆：…"
 * - "update_routine": activity — summary like "定时任务 10月29日 09:00：检查部署"
 * - "session_search": activity (folded)
 * Only things the owner must look at or act on are cards (images, approvals, ask_user); bookkeeping folds into
 * the one-line process summary, and file edits/writes are grouped by the UI into one "改了 N 个文件" line.
 */
export const PIBOT_TOOL_NAMES = [
  "update_plan",
  "memory",
  "update_routine",
  "session_search",
  // capability "web"
  "web_search",
  "web_fetch",
  // capability "image": card with the image as attachment on the assistant message
  "generate_image",
  // capability "shell" (plus pi's read/write/edit/bash; bash and ssh take background=true, which runs a job
  // whose end wakes the bot)
  "check_job",
  "stop_job",
  // capability "shell": puts a workspace file on the assistant message as an attachment
  "attach_file",
  // temporary in-process helper (direct bot chats only, never nested); background=true runs it as a JobKind "agent" job
  "run_subagent",
  // steer a running background helper; finished helpers use run_subagent resume
  "message_subagent",
  "message_user",
  // speak in a group from this bot's shared session (private or another room)
  "message_room",
  "ask_user",
  "request_secret",
] as const;
export type PibotToolName = (typeof PIBOT_TOOL_NAMES)[number];

/** Every request is wrapped with a client-chosen id for correlation. */
export interface RequestFrame {
  id: string;
  req: ClientRequest;
}

// ───────── server -> client ─────────

/** What a silent autonomous run did, for its one-line entry in the background-check history. */
export interface SilentTurnSummary {
  /** tool calls the run made */
  tools: number;
  durationMs: number;
  /** name of the last tool called, if any */
  lastTool?: string;
}

/**
 * The reply a bot gives when it has nothing to say (to a wakeup, a job notice, a bot message).
 * It must never reach a chat; core drops it and the web hides it if one slips through.
 */
export const SILENT_REPLY_MARKER = "NO_REPLY";

/** True when `text` is only the silent marker, give or take markdown, quotes and a full stop. */
export function isSilentReply(text: string): boolean {
  const bare = text
    .trim()
    .replace(/^[*`"'“”‘’\s]+|[*`"'“”‘’\s.!。！]+$/g, "")
    .toLowerCase();
  return bare === "no_reply" || bare === "no reply";
}

export type ServerEvent =
  | { type: "turn.state"; botId: BotId; roomId?: RoomId; state: TurnState }
  | { type: "message.start"; message: ChatMessage }
  | {
      type: "message.delta";
      botId: BotId;
      roomId?: RoomId;
      messageId: MessageId;
      textDelta: string;
      /** true: reasoning text, appended to message.thinking instead of message.text */
      thinking?: true;
    }
  | { type: "message.end"; botId: BotId; roomId?: RoomId; messageId: MessageId; message: ChatMessage }
  | { type: "tool.update"; tool: ToolCallView }
  | { type: "job.update"; job: JobView }
  /** also sent when a bot is created or its config (name/avatar) changes */
  | { type: "bot.update"; bot: BotView }
  | { type: "bot.removed"; botId: BotId }
  /** conversation was reset (any tab): drop local messages/tools for this bot */
  | { type: "chat.reset"; botId: BotId }
  /** A scheduled wakeup ran and the bot chose silence: show only a folded activity entry. */
  /** an autonomous run (wakeup/job) ended without saying anything; summary is absent on older servers */
  | { type: "silent.turn"; botId: BotId; reason: "wakeup" | "job"; at: number; summary?: SilentTurnSummary }
  /** allowChat: the card may offer "allow for this chat" (false for secret-file reads) */
  | { type: "approval.request"; approvalId: ApprovalId; botId: BotId; command: string; reason: string; allowChat?: boolean; roomId?: RoomId }
  /** "skipped": the owner sent a new message or stopped the turn before answering; nothing ran */
  | { type: "approval.resolved"; approvalId: ApprovalId; decision: "allow" | "deny" | "timeout" | "skipped" }
  | { type: "ask.request"; askId: AskId; botId: BotId; question: string; options: string[]; roomId?: RoomId }
  | { type: "ask.resolved"; askId: AskId; answer?: string; decision: "answered" | "timeout" | "skipped" }
  | { type: "secret.request"; secretId: SecretRequestId; botId: BotId; keyName: string; reason?: string; roomId?: RoomId }
  | { type: "secret.resolved"; secretId: SecretRequestId; decision: "provided" | "cancelled" | "timeout" | "skipped" }
  /**
   * A browser helper asks the owner to do one step on the browser screen (sign in, a code, a captcha
   * it could not pass) and waits. Direct chats only. The screen is at BROWSER_SCREEN_PAGE.
   */
  | { type: "browser.handover"; handoverId: HandoverId; botId: BotId; instruction: string }
  | { type: "browser.handover.resolved"; handoverId: HandoverId; decision: "returned" | "cancelled" | "timeout" | "skipped" }
  /** frequent; not folded into bot.update */
  | { type: "bot.activity"; botId: BotId; activity: BotActivity | null }
  /** a helper started, took a step, or finished; frequent */
  | ({ type: "subagent.activity" } & SubagentActivityView)
  /** full current plan; empty items = plan cleared */
  | { type: "plan.update"; botId: BotId; items: PlanItem[]; updatedAt: number }
  | { type: "context.update"; botId: BotId; usage: ContextUsageView }
  /** a queued user message (see ChatMessage.delivery) reached the model */
  | { type: "message.delivery"; botId: BotId; messageId: MessageId; clientId?: string; state: "queued" | "delivered" }
  /** full list of pending wakeups for the bot after any change */
  | { type: "wakeup.update"; botId: BotId; wakeups: WakeupView[] }
  /** context was compacted (manual or automatic); token counts are pi's own, tokensAfter is an estimate */
  | {
      type: "context.compacted";
      botId: BotId;
      at: number;
      auto: boolean;
      tokensBefore?: number;
      tokensAfter?: number;
      /** id of the divider row; history uses the same id, so a reload does not draw it twice */
      dividerId?: string;
    }
  /** room created/changed or its live state (speaker, queue, paused) changed */
  | { type: "room.update"; room: RoomView }
  | { type: "room.removed"; roomId: RoomId }
  /** room conversation was reset */
  | { type: "room.reset"; roomId: RoomId }
  /** the turn failed on the bot's model and was retried once on ModelSettings.fallbackModel */
  | { type: "model.fallback"; botId: BotId; roomId?: RoomId; from: string; to: string; reason: string; at: number }
  /** the owner's reactions on one message changed (every open tab updates that message) */
  | { type: "message.reactions"; botId?: BotId; roomId?: RoomId; messageId: MessageId; reactions: MessageReaction[] };

/**
 * A card still waiting for the owner, as the event that opened it, so a reopened page, another
 * device or a reconnect shows it again. How each one ends:
 * - approval: answered, or expired ("skipped") by a new owner message in its chat, a stop or a
 *   restart. It has no timer. Its tool waits inside the bot's turn.
 * - ask: answered, or void ("skipped") once the owner writes anything else in its chat. The card
 *   ended the bot's turn; the answer starts the next one.
 * - secret: provided or cancelled, whatever else is said meanwhile; only a reset drops it. Also
 *   ends the turn; the outcome starts the next one.
 * An open ask or secret card's tool row stays "running" until then.
 */
export type OpenCardRequest = Extract<ServerEvent, { type: "approval.request" | "ask.request" | "secret.request" }>;

export type ResponseResult =
  | { type: "bots.list"; bots: BotView[] }
  | {
      type: "chat.history";
      messages: ChatMessage[];
      tools: ToolCallView[];
      hasMore: boolean;
      /** latest plan of the conversation, if any (only on the newest page) */
      plan?: PlanItem[];
      /**
       * User messages still waiting in the inbox for the next safe point, so a
       * refreshed tab shows them again (they are not in the transcript yet).
       * Only sent with the newest page.
       */
      pending?: ChatMessage[];
      /** Cards of this chat still waiting for the owner (not a group's). On the newest page, empty when none; absent on older servers. */
      cards?: OpenCardRequest[];
    }
  | { type: "chat.previews"; previews: ChatPreview[] }
  | { type: "rooms.list"; rooms: RoomView[] }
  | {
      type: "room.history";
      messages: ChatMessage[];
      tools: ToolCallView[];
      hasMore: boolean;
      /** Cards this group's turns raised that still wait for the owner. On the newest page, empty when none; absent on older servers. */
      cards?: OpenCardRequest[];
    }
  | { type: "ack" };

export type ServerFrame =
  | { kind: "res"; id: string; ok: true; result: ResponseResult }
  | { kind: "res"; id: string; ok: false; error: { code: string; message: string } }
  | { kind: "ev"; event: ServerEvent };

// ───────── helpers ─────────

export const WS_PATH = "/ws";

/** Tool name -> render class. Unknown tools default to "activity". */
export const TOOL_CLASS_BY_NAME: Record<string, ToolClass> = {
  edit: "deliverable",
  write: "deliverable",
  generate_image: "card",
  ask_user: "card",
  request_secret: "card",
  check_job: "activity",
  stop_job: "activity",
  ask_bot: "activity",
  // M1.6 pibot tools (see PIBOT_TOOL_NAMES)
  schedule_wakeup: "activity",
  cancel_wakeup: "activity",
  list_wakeups: "activity",
  update_routine: "activity",
  memory: "activity",
  update_plan: "silent",
  react: "silent",
  web_search: "activity",
  web_fetch: "activity",
  session_search: "activity",
  run_subagent: "activity",
  message_subagent: "activity",
  message_user: "activity",
  message_room: "activity",
  attach_file: "activity",
  todo: "silent",
};

export function toolClassOf(name: string): ToolClass {
  return TOOL_CLASS_BY_NAME[name] ?? "activity";
}

export * from "./api.js";
