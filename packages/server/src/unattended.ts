/**
 * Daily cap on runs nobody asked for (timed wakeups, webhooks, messages from other bots), so a
 * heartbeat loop or two bots talking to each other cannot burn tokens all night. Counts live in
 * memory: a restart resets today's count, which is fine for a guard against runaway loops.
 */
export interface UnattendedGuard {
  /** True while botId still has unattended runs left today. Does not count. */
  allowed(botId: string): boolean;
  /** Counts one run. Returns false (and counts nothing) once today's limit is used up. */
  take(botId: string): boolean;
}

export interface UnattendedGuardOptions {
  limit(): number;
  now(): number;
  /** Called once per bot per day, the first time a run is refused. */
  onLimit(botId: string, limit: number): void;
}

function localDate(ms: number): string {
  const date = new Date(ms);
  return `${String(date.getFullYear())}-${String(date.getMonth() + 1)}-${String(date.getDate())}`;
}

export function createUnattendedGuard(options: UnattendedGuardOptions): UnattendedGuard {
  let day = "";
  const counts = new Map<string, number>();
  const told = new Set<string>();

  const rollOver = (): void => {
    const today = localDate(options.now());
    if (today === day) return;
    day = today;
    counts.clear();
    told.clear();
  };

  const refuse = (botId: string, limit: number): false => {
    if (!told.has(botId)) {
      told.add(botId);
      options.onLimit(botId, limit);
    }
    return false;
  };

  return {
    allowed(botId) {
      rollOver();
      const limit = options.limit();
      if ((counts.get(botId) ?? 0) < limit) return true;
      return refuse(botId, limit);
    },
    take(botId) {
      rollOver();
      const limit = options.limit();
      const used = counts.get(botId) ?? 0;
      if (used >= limit) return refuse(botId, limit);
      counts.set(botId, used + 1);
      return true;
    },
  };
}

export function unattendedLimitNotice(limit: number): string {
  return `今天自动运行已满 ${String(limit)} 次。之后的定时任务、外部事件和其他助手的消息先暂停，明天 0 点恢复；需要的话可以在 设置 → 权限 调高上限。`;
}
