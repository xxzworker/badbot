import {
  API_BASE,
  BRANDING_PATH,
  CSRF_HEADER,
  TRANSCRIBE_PATH,
  type ApiError,
  type ApiTokenView,
  type Attachment,
  type AuthSessionView,
  type AuthState,
  type BrandingInfo,
  type TranscribeResult,
  type BotConfigView,
  type BotId,
  type SkillListResult,
  type SkillDetailResult,
  type LibraryListResult,
  type ChangePasswordRequest,
  type DisableTotpRequest,
  type EnableTotpRequest,
  type CreateApiTokenRequest,
  type CreateApiTokenResult,
  type CreateBotRequest,
  type CreateWakeupRequest,
  type CreateRoomRequest,
  type HostInput,
  type HostListResponse,
  type HostTestRequest,
  type HostTestResult,
  type HostView,
  type HookTokenResult,
  type HookView,
  type JobListResult,
  type JobId,
  type LoginRequest,
  type LoginResult,
  type TotpEnrollment,
  type TotpStatus,
  type McpPreset,
  type McpServerInput,
  type McpServerView,
  type MemoryListResult,
  type ModelOption,
  type Profile,
  type ProviderId,
  type ProviderTestInput,
  type ProviderTestResult,
  type ProviderView,
  type RoomConfigView,
  type RoomId,
  type SearchHit,
  type SearchResult,
  type NoteBody,
  type SaveMemoryNotesRequest,
  type SecuritySettings,
  type TimezoneSettings,
  type BackupInfo,
  type SettingsView,
  type SetupRequest,
  type UpdateBotRequest,
  type UpdateProfileRequest,
  type UpdateProviderRequest,
  type UpdateRoomRequest,
  type UpdateSecurityRequest,
  type UpdateWakeupRequest,
  type UsageReport,
  type WakeupListResult,
  type WakeupView,
} from "@pibot/protocol";
import type { ConversationKey } from "../types.js";

export class ApiRequestError extends Error {
  public readonly code: string;
  public readonly status: number;
  public readonly fields?: Record<string, string> | undefined;

  constructor(status: number, error: Partial<ApiError>) {
    super(error.message || getFallbackChineseMessage(status));
    this.name = "ApiRequestError";
    this.status = status;
    this.code = error.code || `HTTP_${status}`;
    this.fields = error.fields;
  }
}

function getFallbackChineseMessage(status: number): string {
  switch (status) {
    case 400:
      return "请求参数有误";
    case 401:
      return "未登录或登录已过期，请重新登录";
    case 403:
      return "没有操作权限或请求被拒绝";
    case 404:
      return "请求的资源不存在";
    case 409:
      return "操作冲突，可能存在重复数据或运行中任务";
    case 429:
      return "尝试次数过多，请稍后再试";
    case 500:
    case 502:
    case 503:
    case 504:
      return "服务器内部错误，请稍后再试";
    default:
      return `请求失败 (${status})`;
  }
}

export class ApiClient {
  private csrfToken: string | null = null;
  private csrfRevision = 0;
  private basePath: string;

  constructor(basePath: string = API_BASE) {
    this.basePath = basePath;
  }

  public setCsrfToken(token: string | null | undefined): void {
    this.csrfToken = token ?? null;
    this.csrfRevision += 1;
  }

  public getCsrfToken(): string | null {
    return this.csrfToken;
  }

  public async request<T>(
    endpoint: string,
    options: RequestInit = {}
  ): Promise<T> {
    const url = `${this.basePath}${endpoint.startsWith("/") ? endpoint : `/${endpoint}`}`;
    const headers = new Headers(options.headers);

    const method = (options.method || "GET").toUpperCase();

    // Attach CSRF token on non-GET / non-HEAD requests
    if (method !== "GET" && method !== "HEAD") {
      if (this.csrfToken && !headers.has(CSRF_HEADER)) {
        headers.set(CSRF_HEADER, this.csrfToken);
      }
      // Only declare JSON when there is a body: Fastify rejects an empty body
      // sent as application/json with 400 (that silently broke logout/reset).
      const hasBody = options.body !== undefined && options.body !== null;
      if (hasBody && !headers.has("Content-Type") && !(options.body instanceof FormData)) {
        headers.set("Content-Type", "application/json");
      }
    }

    const res = await fetch(url, {
      ...options,
      method,
      headers,
      credentials: "include",
    });

    if (!res.ok) {
      let errBody: Partial<ApiError> = {};
      try {
        errBody = (await res.json()) as Partial<ApiError>;
      } catch {
        // Fall back to plain text or status
      }
      throw new ApiRequestError(res.status, errBody);
    }

    if (res.status === 204) {
      return undefined as unknown as T;
    }

    const contentType = res.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      return (await res.json()) as T;
    }

    return (await res.text()) as unknown as T;
  }

  // ───────── branding ─────────

  public async getBranding(): Promise<BrandingInfo> {
    return this.request<BrandingInfo>(BRANDING_PATH);
  }

  // ───────── auth ─────────

  public async getAuthState(): Promise<AuthState> {
    const revision = this.csrfRevision;
    const state = await this.request<AuthState>("/auth/state");
    if (revision === this.csrfRevision) {
      this.setCsrfToken(state.csrfToken);
    }
    return state;
  }

  public async setup(data: SetupRequest): Promise<LoginResult> {
    const res = await this.request<LoginResult>("/auth/setup", {
      method: "POST",
      body: JSON.stringify(data),
    });
    if (res.csrfToken) {
      this.setCsrfToken(res.csrfToken);
    }
    return res;
  }

  public async login(data: LoginRequest): Promise<LoginResult> {
    const res = await this.request<LoginResult>("/auth/login", {
      method: "POST",
      body: JSON.stringify(data),
    });
    if (res.csrfToken) {
      this.setCsrfToken(res.csrfToken);
    }
    return res;
  }

  public async getTotpStatus(): Promise<TotpStatus> {
    return this.request<TotpStatus>("/auth/totp");
  }

  public async enrollTotp(data: { currentPassword: string }): Promise<TotpEnrollment> {
    return this.request<TotpEnrollment>("/auth/totp/enroll", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  public async enableTotp(data: EnableTotpRequest): Promise<void> {
    await this.request<void>("/auth/totp/enable", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  public async disableTotp(data: DisableTotpRequest): Promise<void> {
    await this.request<void>("/auth/totp/disable", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  public async logout(): Promise<void> {
    await this.request<void>("/auth/logout", {
      method: "POST",
    });
    this.setCsrfToken(null);
  }

  public async changePassword(data: ChangePasswordRequest): Promise<void> {
    await this.request<void>("/auth/password", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  // ───────── profile / me ─────────

  public async getProfile(): Promise<Profile> {
    return this.request<Profile>("/me");
  }

  public async updateProfile(data: UpdateProfileRequest): Promise<Profile> {
    return this.request<Profile>("/me", {
      method: "PATCH",
      body: JSON.stringify(data),
    });
  }

  public async getSessions(): Promise<{ sessions: AuthSessionView[] }> {
    return this.request<{ sessions: AuthSessionView[] }>("/me/sessions");
  }

  public async deleteSession(id: string): Promise<void> {
    await this.request<void>(`/me/sessions/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  }

  public async getTokens(): Promise<{ tokens: ApiTokenView[] }> {
    return this.request<{ tokens: ApiTokenView[] }>("/me/tokens");
  }

  public async createToken(data: CreateApiTokenRequest): Promise<CreateApiTokenResult> {
    return this.request<CreateApiTokenResult>("/me/tokens", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  public async deleteToken(id: string): Promise<void> {
    await this.request<void>(`/me/tokens/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  }

  public async getUsage(days: number = 30): Promise<UsageReport> {
    return this.request<UsageReport>(`/me/usage?days=${encodeURIComponent(days)}`);
  }

  // ───────── settings ─────────

  public async getSettings(): Promise<SettingsView> {
    return this.request<SettingsView>("/settings");
  }

  public async updateProvider(
    id: ProviderId,
    data: UpdateProviderRequest
  ): Promise<ProviderView> {
    return this.request<ProviderView>(`/settings/providers/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(data),
    });
  }

  /** draft: unsaved key / address from a dialog; omitted fields use the saved ones */
  public async testProvider(id: ProviderId, draft?: ProviderTestInput): Promise<ProviderTestResult> {
    return this.request<ProviderTestResult>(
      `/settings/providers/${encodeURIComponent(id)}/test`,
      {
        method: "POST",
        ...(draft !== undefined ? { body: JSON.stringify(draft) } : {}),
      }
    );
  }

  public async updateSecurity(
    data: UpdateSecurityRequest
  ): Promise<SecuritySettings> {
    return this.request<SecuritySettings>("/settings/security", {
      method: "PUT",
      body: JSON.stringify(data),
    });
  }

  public async forgetSecret(name: string): Promise<void> {
    await this.request<unknown>(`/settings/secrets/${encodeURIComponent(name)}`, { method: "DELETE" });
  }

  public async setDailyBackup(daily: boolean): Promise<void> {
    await this.request<unknown>("/settings/backup", { method: "PUT", body: JSON.stringify({ daily }) });
  }

  public async backup(): Promise<BackupInfo> {
    return this.request<BackupInfo>("/settings/backup", { method: "POST" });
  }

  public async getTimezone(): Promise<TimezoneSettings> {
    return this.request<TimezoneSettings>("/settings/timezone");
  }

  public async updateTimezone(timezone: string | null): Promise<TimezoneSettings> {
    return this.request<TimezoneSettings>("/settings/timezone", {
      method: "PUT",
      body: JSON.stringify({ timezone }),
    });
  }

  /** Models a bot may switch to; all = every model of the ready providers, enabled or not. */
  public async getModels(all = false): Promise<{ models: ModelOption[] }> {
    return this.request<{ models: ModelOption[] }>(all ? "/models?all=1" : "/models");
  }

  // ───────── bots ─────────

  public async getBots(): Promise<{ bots: BotConfigView[] }> {
    return this.request<{ bots: BotConfigView[] }>("/bots");
  }

  public async createBot(data: CreateBotRequest): Promise<BotConfigView> {
    return this.request<BotConfigView>("/bots", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  public async updateBot(id: BotId, data: UpdateBotRequest): Promise<BotConfigView> {
    return this.request<BotConfigView>(`/bots/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    });
  }

  public async deleteBot(id: BotId): Promise<void> {
    await this.request<void>(`/bots/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  }

  public async resetBot(id: BotId): Promise<void> {
    await this.request<void>(`/bots/${encodeURIComponent(id)}/reset`, {
      method: "POST",
    });
  }

  public async exportBot(id: BotId): Promise<string> {
    return this.request<string>(`/bots/${encodeURIComponent(id)}/export`);
  }

  // ───────── long-term memory (记忆) ─────────

  public async getMemories(botId?: BotId): Promise<MemoryListResult> {
    const query = botId ? `?botId=${encodeURIComponent(botId)}` : "";
    return this.request<MemoryListResult>(`/memories${query}`);
  }

  public async saveMemoryNotes(data: SaveMemoryNotesRequest): Promise<void> {
    await this.request<void>("/memories/batch", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  public async deleteMemory(id: string): Promise<void> {
    await this.request<void>(`/memories/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  }

  public async getNoteBody(id: string): Promise<NoteBody> {
    return this.request<NoteBody>(`/memories/${encodeURIComponent(id)}/body`);
  }

  /** A blank body removes it. */
  public async saveNoteBody(id: string, body: string): Promise<void> {
    await this.request<void>(`/memories/${encodeURIComponent(id)}/body`, {
      method: "PUT",
      body: JSON.stringify({ body } satisfies NoteBody),
    });
  }

  // ───────── skills (技能) ─────────

  public async getSkills(): Promise<SkillListResult> {
    return this.request<SkillListResult>("/skills");
  }

  /** One skill's SKILL.md: the settings list never carries bodies, this is the only read. */
  public async getSkill(name: string): Promise<SkillDetailResult> {
    return this.request<SkillDetailResult>(`/skills/${encodeURIComponent(name)}`);
  }

  public async deleteSkill(name: string): Promise<void> {
    await this.request<void>(`/skills/${encodeURIComponent(name)}`, { method: "DELETE" });
  }

  // ───────── library (资料库) ─────────

  public async getLibrary(botId: BotId): Promise<LibraryListResult> {
    return this.request<LibraryListResult>(`/bots/${encodeURIComponent(botId)}/library`);
  }

  // ───────── wakeups (提醒) ─────────

  public async getWakeups(botId: BotId): Promise<WakeupListResult> {
    return this.request<WakeupListResult>(`/bots/${encodeURIComponent(botId)}/wakeups`);
  }

  public async deleteWakeup(botId: BotId, wakeupId: string): Promise<void> {
    await this.request<void>(`/bots/${encodeURIComponent(botId)}/wakeups/${encodeURIComponent(wakeupId)}`, {
      method: "DELETE",
    });
  }

  public async createWakeup(botId: BotId, data: CreateWakeupRequest): Promise<WakeupView> {
    return this.request<WakeupView>(`/bots/${encodeURIComponent(botId)}/wakeups`, {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  public async updateWakeup(
    botId: BotId,
    wakeupId: string,
    data: UpdateWakeupRequest,
  ): Promise<WakeupView> {
    return this.request<WakeupView>(
      `/bots/${encodeURIComponent(botId)}/wakeups/${encodeURIComponent(wakeupId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(data),
      },
    );
  }

  public async testWakeup(botId: BotId, wakeupId: string): Promise<WakeupView> {
    return this.request<WakeupView>(
      `/bots/${encodeURIComponent(botId)}/wakeups/${encodeURIComponent(wakeupId)}/test`,
      { method: "POST" },
    );
  }

  // ───────── external events (webhook) ─────────

  public async getHook(botId: BotId): Promise<HookView> {
    return this.request<HookView>(`/bots/${encodeURIComponent(botId)}/hook`);
  }

  /** Creates or rotates the token; the raw token is only returned here. */
  public async createHook(botId: BotId): Promise<HookTokenResult> {
    return this.request<HookTokenResult>(`/bots/${encodeURIComponent(botId)}/hook`, {
      method: "POST",
    });
  }

  public async deleteHook(botId: BotId): Promise<void> {
    await this.request<void>(`/bots/${encodeURIComponent(botId)}/hook`, {
      method: "DELETE",
    });
  }

  // ───────── search (聊天搜索) ─────────

  public async search(query: string, chat?: ConversationKey, limit = 20): Promise<SearchResult> {
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    if (chat !== undefined) params.set("chat", chat);
    return this.request<SearchResult>(`/search?${params.toString()}`);
  }

  // ───────── media upload ─────────

  public async uploadMedia(file: File): Promise<Attachment> {
    const formData = new FormData();
    formData.append("file", file);

    const headers: Record<string, string> = {};
    if (this.csrfToken) {
      headers[CSRF_HEADER] = this.csrfToken;
    }

    const res = await fetch(`${this.basePath}/media`, {
      method: "POST",
      body: formData,
      headers,
      credentials: "include",
    });

    if (!res.ok) {
      let errBody: Partial<ApiError> = {};
      try {
        errBody = (await res.json()) as Partial<ApiError>;
      } catch {
        // fallback
      }
      throw new ApiRequestError(res.status, errBody);
    }

    return (await res.json()) as Attachment;
  }

  public async transcribeAudio(blob: Blob, filename: string): Promise<TranscribeResult> {
    const formData = new FormData();
    formData.append("file", blob, filename);
    return this.request<TranscribeResult>(TRANSCRIBE_PATH, { method: "POST", body: formData });
  }

  // ───────── group chats (rooms) ─────────

  public async getRooms(): Promise<{ rooms: RoomConfigView[] }> {
    return this.request<{ rooms: RoomConfigView[] }>("/rooms");
  }

  public async createRoom(data: CreateRoomRequest): Promise<RoomConfigView> {
    return this.request<RoomConfigView>("/rooms", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  public async updateRoom(id: RoomId, data: UpdateRoomRequest): Promise<RoomConfigView> {
    return this.request<RoomConfigView>(`/rooms/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    });
  }

  public async deleteRoom(id: RoomId): Promise<void> {
    await this.request<void>(`/rooms/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  }

  public async resetRoom(id: RoomId): Promise<void> {
    await this.request<void>(`/rooms/${encodeURIComponent(id)}/reset`, {
      method: "POST",
    });
  }

  // ───────── jobs ─────────

  public async getJobs(botId: BotId): Promise<JobListResult> {
    return this.request<JobListResult>(`/bots/${encodeURIComponent(botId)}/jobs`);
  }

  public async getJobLog(id: JobId, tail = 200): Promise<string> {
    return this.request<string>(`/jobs/${encodeURIComponent(id)}/log?tail=${tail}`);
  }

  // ───────── remote machines (hosts) ─────────

  public async getHosts(): Promise<HostListResponse> {
    return this.request<HostListResponse>("/hosts");
  }

  public async createHost(data: HostInput): Promise<HostView> {
    return this.request<HostView>("/hosts", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  public async updateHost(id: string, data: HostInput): Promise<HostView> {
    return this.request<HostView>(`/hosts/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(data),
    });
  }

  public async deleteHost(id: string): Promise<void> {
    await this.request<void>(`/hosts/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  }

  public async testHost(id: string, data?: HostTestRequest): Promise<HostTestResult> {
    return this.request<HostTestResult>(`/hosts/${encodeURIComponent(id)}/test`, {
      method: "POST",
      body: JSON.stringify(data ?? {}),
    });
  }

  // ───────── MCP presets & servers ─────────

  public async getMcpPresets(): Promise<{ presets: McpPreset[] }> {
    return this.request<{ presets: McpPreset[] }>("/mcp/presets");
  }

  public async getMcpServers(): Promise<{ servers: McpServerView[] }> {
    return this.request<{ servers: McpServerView[] }>("/mcp/servers");
  }

  public async createMcpServer(data: McpServerInput): Promise<McpServerView> {
    return this.request<McpServerView>("/mcp/servers", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  public async updateMcpServer(name: string, data: McpServerInput): Promise<McpServerView> {
    return this.request<McpServerView>(`/mcp/servers/${encodeURIComponent(name)}`, {
      method: "PUT",
      body: JSON.stringify(data),
    });
  }

  public async deleteMcpServer(name: string): Promise<void> {
    await this.request<void>(`/mcp/servers/${encodeURIComponent(name)}`, {
      method: "DELETE",
    });
  }

  public async restartMcpServer(name: string): Promise<McpServerView> {
    return this.request<McpServerView>(`/mcp/servers/${encodeURIComponent(name)}/restart`, {
      method: "POST",
    });
  }
}

export const api = new ApiClient();
