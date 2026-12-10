import { randomUUID } from "node:crypto";
import { chmodSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, posix, resolve } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { API_BASE, CSRF_HEADER, isModelEnabled, isThinkingLevel, parseModelSettings, SESSION_COOKIE, DEFAULT_PREFERENCES, APPROVAL_MODES, DEFAULT_SECURITY, MAX_UPLOAD_BYTES, mediaTypeOf, type Attachment, type AuthSessionView, type BackupInfo, type BotCapabilities, type DataInfo, type BotConfigView, type BusyInputMode, type ChatProviderId, type ModelOption, type ModelSettings, type Preferences, type Profile, type ProviderId, type SearchEngine, type ProviderView, type QuietHours, type SecuritySettings, type TimezoneSettings, type ServerEvent, type ThemePreference, type SkillListResult, type SkillView } from "@pibot/protocol";
import { clearSessionCookieHeader, csrfTokenFromSession, hashPassword, LoginRateLimiter, newApiToken, newSessionToken, originAllowed, readBearer, readCookie, requireCsrfHeader, SESSION_MAX_LIFE_MS, SESSION_RENEW_REMAINING_MS, SESSION_TTL_MS, SESSION_TOUCH_INTERVAL_MS, sessionCookieHeader, sessionLabel, setupAllowedHere, safeEqual, sha256Hex, validatePassword, verifyPassword } from "./auth.js";
import type { AppStoreLike, AuthSessionRecord, BotRuntimeLike, OwnerRecord, PromptImage, ReadHistory, McpHostLike, RoomHostLike, SessionPoolLike, WakeupService, JobRuntimeLike, SkillsAccess } from "./contracts.js";
import type { FeishuChannelLike } from "./channels/feishu.js";
import type { TelegramChannelLike } from "./channels/telegram.js";
import { registerWakeupRoutes } from "./routes-wakeups.js";
import { registerLibraryRoutes } from "./routes-library.js";
import { registerHookRoutes } from "./routes-hooks.js";
import { HttpError, isRecord, numberField, stringField } from "./errors.js";
import { MIN_CONTEXT_BUDGET_TOKENS } from "./config.js";
import { parseMultipartFile } from "./multipart.js";
import { registerChannelRoutes } from "./routes-channels.js";
import { registerAuthRoutes } from "./routes-auth.js";
import { registerBrandingRoutes } from "./routes-branding.js";
import { registerPushRoutes } from "./routes-push.js";
import { registerSettingsRoutes, registerSettingsLifecycle } from "./routes-settings.js";
import { registerBotRoutes } from "./routes-bots.js";
import { registerMediaRoutes } from "./routes-media.js";
import { registerHelperScreenRoutes } from "./helper-screens.js";
import { registerTranscribeRoutes } from "./routes-transcribe.js";
import { registerSkillRoutes } from "./routes-skills.js";
export { mergeSkillViews, registerSkillRoutes } from "./routes-skills.js";
import { registerMemoryRoutes } from "./routes-memory.js";
import { registerRoomRoutes, rethrowRoom } from "./routes-rooms.js";
import { registerMcpRoutes } from "./routes-mcp.js";
import { registerHostRoutes } from "./routes-hosts.js";
import { FileSecretsStore } from "./secrets.js";
import type { PushServiceLike } from "./push.js";
import {
  buildProviderTestRequest,
  isProviderId,
  providerIsReady,
  providerMeta,
} from "./providers.js";

export const BOT_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;
export const SETTINGS_SECURITY = "security";
export const SETTINGS_BACKUP = "backup";
const DAILY_BACKUP_AGE_MS = 23 * 60 * 60 * 1000;
export const SETTINGS_TIMEZONE = "timezone";
export const SETTINGS_MODELS = "model_settings";

import type { HttpDeps } from "./http-deps.js";
export type { HttpDeps } from "./http-deps.js";

import { type Principal, asRecord, parseMutedBots, parsePreferences, toProfile, clientIp, isSecure, headerMap, cookieHeader, remoteAddressOf, hostOf, originOf, providerIdOf, parseBusyMode, parseQuietHours, parseContextBudgetTokens, CAPABILITY_KEYS, validateMachineBinding, parseCapabilities, parseTheme, listBackups, dailyBackupOn, createBackup, dataInfo, readSecurity, SYSTEM_TIMEZONE, isValidTimezone, applyStoredTimezone, readTimezone, readModelSettings, effectiveDefaultModel, enabledModels, providerExtras, toProviderView, promoteBotsAfterKeySave, revokeBotsAfterKeyClear, toBotView, toSessionView, archiveBotSession, resetBotConversation, applyPersonaChange, daysAgoDate, mediaFilePath, attachmentToImage, parseByteRange } from "./http-parse.js";
export { type Principal, asRecord, parseMutedBots, parsePreferences, toProfile, clientIp, isSecure, headerMap, cookieHeader, remoteAddressOf, hostOf, originOf, providerIdOf, parseBusyMode, parseQuietHours, parseContextBudgetTokens, CAPABILITY_KEYS, validateMachineBinding, parseCapabilities, parseTheme, listBackups, dailyBackupOn, createBackup, dataInfo, readSecurity, SYSTEM_TIMEZONE, isValidTimezone, applyStoredTimezone, readTimezone, readModelSettings, effectiveDefaultModel, enabledModels, providerExtras, toProviderView, promoteBotsAfterKeySave, revokeBotsAfterKeyClear, toBotView, toSessionView, archiveBotSession, resetBotConversation, applyPersonaChange, daysAgoDate, mediaFilePath, attachmentToImage, parseByteRange } from "./http-parse.js";
import { testProvider, issueSession, lookupPrincipal, requirePrincipal, stillAuthorized, wsAuthorized } from "./auth-http.js";
export { testProvider, issueSession, lookupPrincipal, requirePrincipal, stillAuthorized, wsAuthorized } from "./auth-http.js";
export async function registerHttpRoutes(app: FastifyInstance, deps: HttpDeps): Promise<void> {
  registerSettingsLifecycle(app, deps);
  await app.register(
    async (api) => {
      registerBrandingRoutes(api, deps);
      registerAuthRoutes(api, deps);
      registerPushRoutes(api, deps);
      registerSettingsRoutes(api, deps);
      registerBotRoutes(api, deps);
      registerMediaRoutes(api, deps);
      if (deps.helperScreens !== undefined) {
        const screens = deps.helperScreens;
        registerHelperScreenRoutes(api, { screens, requireOwner: (request) => void requirePrincipal(deps, request) });
      }
      registerTranscribeRoutes(api, deps);
      registerSkillRoutes(api, deps);

      registerMemoryRoutes(api, deps, requirePrincipal);
      registerRoomRoutes(api, deps, requirePrincipal);
      registerMcpRoutes(api, deps, requirePrincipal);
      await registerWakeupRoutes(api, deps);
      registerLibraryRoutes(api, deps);
      await registerHookRoutes(api, deps);
      registerChannelRoutes(api, deps);
      if (deps.store.hosts !== undefined && deps.ssh !== undefined) {
        await registerHostRoutes(
          api,
          {
            store: deps.store,
            ssh: deps.ssh,
            now: deps.now,
            ...(deps.onHostChanged === undefined ? {} : { onHostChanged: deps.onHostChanged }),
          },
          (request) => requirePrincipal(deps, request),
        );
      }
    },
    { prefix: API_BASE },
  );
}
