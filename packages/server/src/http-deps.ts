import type { ModelOption, ServerEvent } from "@pibot/protocol";
import type { FileSecretsStore } from "./secrets.js";
import type { AppStoreLike, InboxRepoLike, ReadHistory, SessionPoolLike, WakeupService, JobRuntimeLike, RoomHostLike, McpHostLike, SkillsAccess } from "./contracts.js";
import type { FeishuChannelLike } from "./channels/feishu.js";
import type { TelegramChannelLike } from "./channels/telegram.js";
import type { PushServiceLike } from "./push.js";
import type { LocalLoginToken } from "./auth.js";
import type { BrandingService } from "./branding.js";

export interface HttpDeps {
  store: AppStoreLike;
  secrets: FileSecretsStore;
  dataDir: string;
  branding?: BrandingService;
  minPasswordLength?: number;
  workspaceDir?: string;
  pool: SessionPoolLike;
  readHistory: ReadHistory;
  listModels: () => ModelOption[];
  fetchFn: typeof fetch;
  now: () => number;
  envToken?: string;
  broadcast: (event: ServerEvent) => void;
  pendingRestart: Set<string>;
  defaultModel: string;
  trustProxy: boolean;
  inbox?: InboxRepoLike;
  wakeups?: WakeupService;
  /** Fire-and-forget: the inbound hook route answers 202 without waiting for the turn. */
  deliverExternalEvent?: (botId: string, source: string, body: string) => void;
  /** bot-written skills under the workspace; absent when the server has no workspace */
  skills?: SkillsAccess;
  jobRuntime?: JobRuntimeLike;
  rooms?: RoomHostLike;
  pushService?: PushServiceLike;
  telegram?: TelegramChannelLike;
  feishu?: FeishuChannelLike;
  mcp?: McpHostLike;
  /** What running helpers see on their screens (GET /subagents/:id/screen). */
  helperScreens?: Pick<import("./helper-screens.js").HelperScreens, "frame">;
  ssh?: import("./routes-hosts.js").HostRouteDeps["ssh"];
  onHostChanged?: (hostId: string) => Promise<void>;
  /** Writes a data snapshot to archivePath (admin backupDataDir with the live database). */
  backup?: (archivePath: string) => void;
  /** shown on the storage page */
  version?: string;
  /** A session or token was revoked: close WebSockets that no longer authenticate. */
  onAuthRevoked?: () => void;
  localLogin?: LocalLoginToken;
}
