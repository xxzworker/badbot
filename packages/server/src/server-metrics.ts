import { statSync } from "node:fs";
import { sessionFilePath } from "@pibot/core";
import type { BotConfigView, BotView } from "@pibot/protocol";
import type { BotConfig } from "./config.js";
import type { SessionPoolLike, InboxRepoLike } from "./contracts.js";

export interface ServerMetricsDependencies {
  dataDir: string;
  pool: SessionPoolLike;
  inbox: InboxRepoLike | undefined;
  listBotConfigs: () => Array<BotConfig | BotConfigView>;
  nextWakeupAt: Map<string, number>;
}

export function createServerMetrics(deps: ServerMetricsDependencies) {
  const rememberWakeups = (botId: string, wakeups: Array<{ at: number; paused?: boolean }>): void => {
    const active = wakeups.filter((wakeup) => wakeup.paused !== true);
    if (active.length === 0) {
      deps.nextWakeupAt.delete(botId);
      return;
    }
    let min = active[0]?.at ?? 0;
    for (const wakeup of active) {
      if (wakeup.at < min) min = wakeup.at;
    }
    deps.nextWakeupAt.set(botId, min);
  };
  const sessionMtime = (botId: string): number | undefined => {
    try {
      return statSync(sessionFilePath(deps.dataDir, botId)).mtimeMs;
    } catch {
      return undefined;
    }
  };
  const botViews = (): BotView[] => deps.listBotConfigs().map((config) => {
    const bot = deps.pool.get(config.id);
    const busy = bot?.busyState() ?? { running: false, activeJobs: 0, compacting: false };
    const avatar = "avatar" in config ? config.avatar : undefined;
    const activity = bot?.session.getActivity?.() ?? null;
    const context = bot?.session.getContextUsage?.();
    const wakeup = deps.nextWakeupAt.get(config.id);
    const lastMessageAt = sessionMtime(config.id);
    return {
      id: config.id,
      name: config.name,
      ...(avatar !== undefined ? { avatar } : {}),
      state: busy.running ? "running" : "idle",
      activeJobs: busy.activeJobs,
      ...(activity !== null && activity !== undefined ? { activity } : {}),
      ...(context !== undefined ? { context } : {}),
      ...(wakeup !== undefined ? { nextWakeupAt: wakeup } : {}),
      ...(lastMessageAt !== undefined ? { lastMessageAt } : {}),
    };
  });
  const poolStats = (): { pooledBots: number; liveSessions: number; evictionsSinceBoot: number } => {
    const source: unknown = deps.pool;
    if (typeof source === "object" && source !== null && "stats" in source && typeof source.stats === "function") {
      const raw: unknown = source.stats();
      if (typeof raw === "object" && raw !== null) {
        const record = raw as Record<string, unknown>;
        if (typeof record["pooledBots"] === "number" && typeof record["liveSessions"] === "number" && typeof record["evictionsSinceBoot"] === "number") return { pooledBots: record["pooledBots"], liveSessions: record["liveSessions"], evictionsSinceBoot: record["evictionsSinceBoot"] };
      }
    }
    let pooledBots = 0;
    let liveSessions = 0;
    for (const config of deps.listBotConfigs()) {
      const bot = deps.pool.get(config.id);
      if (bot === undefined) continue;
      pooledBots += 1;
      if (bot.busyState().running) liveSessions += 1;
    }
    return { pooledBots, liveSessions, evictionsSinceBoot: 0 };
  };
  const queuedInboxRows = (): number => {
    const inbox = deps.inbox;
    if (inbox === undefined || typeof inbox !== "object" || !("countByStatus" in inbox) || typeof inbox.countByStatus !== "function") return 0;
    const count: unknown = inbox.countByStatus("queued");
    return typeof count === "number" ? count : 0;
  };
  return { botViews, poolStats, queuedInboxRows, rememberWakeups };
}

