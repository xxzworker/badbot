import type { BotId, ServerEvent } from "@pibot/protocol";
import type { BotSession } from "./bot-session.js";
import type { BusyState } from "./policy/types.js";

/** The group chat an event belongs to; undefined for private-chat events. */
export function eventRoomId(event: ServerEvent): string | undefined {
  switch (event.type) {
    case "message.start":
    case "message.end":
      return event.message.roomId;
    case "message.delta":
    case "turn.state":
    case "model.fallback":
      return event.roomId;
    case "tool.update":
      return event.tool.roomId;
    case "bot.activity":
      return event.activity?.roomId;
    case "job.update":
      return event.job.roomId;
    default:
      return undefined;
  }
}

/** Room bubbles are broadcast by RoomRuntime; the pool must not also put them in private chat. */
function roomScopedChat(event: ServerEvent): boolean {
  return eventRoomId(event) !== undefined;
}

/** A bot that currently has a live pi session. */
export interface PooledBot {
  readonly botId: BotId;
  readonly session: BotSession;
  /** Snapshot of the state `decideInbound` needs. */
  busyState(): BusyState;
}

export interface SessionPoolOptions {
  createSession(botId: BotId): Promise<BotSession>;
  activeJobs?: (botId: BotId) => number;
  /** Idle time before an otherwise safe session is released. Zero disables eviction. */
  idleTimeoutMs?: number;
  /** Injectable wall clock for deterministic eviction tests. */
  now?: () => number;
  /** Inbox rows which still need this bot's session must prevent eviction. */
  hasQueuedInbox?: (botId: BotId) => boolean;
  /** Pending approvals keep the session available for an eventual tool result. */
  hasPendingApproval?: (botId: BotId) => boolean;
  /** A room member currently speaking owns its session until the turn settles. */
  isSpeakingInRoom?: (botId: BotId) => boolean;
  /** Called once for each session evicted by the idle sweep. */
  onEviction?: (botId: BotId) => void;
  /** Override the sweep cadence in tests; defaults to the idle timeout. */
  sweepIntervalMs?: number;
}

interface PooledBotState {
  botId: BotId;
  session: BotSession;
  running: boolean;
  unsubscribe: () => void;
  lastUsedAt: number;
}

/**
 * Map<botId, BotSession> with lazy creation and deterministic disposal.
 *
 * The pool owns the only subscription to each session: it derives BusyState from
 * the turn.state events and fans every protocol event out to its own listeners,
 * so an arbitrary number of WebSocket clients can attach without touching pi.
 */
/** Factory form: the server reaches core through a dynamic import, not a class reference. */
export function createSessionPool(options: SessionPoolOptions): SessionPool {
  return new SessionPool(options);
}

export class SessionPool {
  private readonly createSession: (botId: BotId) => Promise<BotSession>;
  private readonly activeJobs: (botId: BotId) => number;
  private readonly idleTimeoutMs: number;
  private readonly now: () => number;
  private readonly hasQueuedInbox: (botId: BotId) => boolean;
  private readonly hasPendingApproval: (botId: BotId) => boolean;
  private readonly isSpeakingInRoom: (botId: BotId) => boolean;
  private readonly onEviction: (botId: BotId) => void;
  private readonly bots = new Map<BotId, PooledBotState>();
  private readonly pending = new Map<BotId, Promise<PooledBot>>();
  private readonly listeners = new Set<(botId: BotId, event: ServerEvent) => void>();
  private readonly sweepTimer: ReturnType<typeof setInterval> | undefined;
  private evictionsSinceBoot = 0;

  constructor(options: SessionPoolOptions) {
    this.createSession = options.createSession;
    this.activeJobs = options.activeJobs ?? (() => 0);
    this.idleTimeoutMs = options.idleTimeoutMs ?? 30 * 60 * 1000;
    if (!Number.isFinite(this.idleTimeoutMs) || this.idleTimeoutMs < 0) {
      throw new RangeError(`idleTimeoutMs must be a non-negative number, got ${String(this.idleTimeoutMs)}`);
    }
    this.now = options.now ?? Date.now;
    this.hasQueuedInbox = options.hasQueuedInbox ?? (() => false);
    this.hasPendingApproval = options.hasPendingApproval ?? (() => false);
    this.isSpeakingInRoom = options.isSpeakingInRoom ?? (() => false);
    this.onEviction = options.onEviction ?? (() => undefined);
    if (this.idleTimeoutMs > 0) {
      const interval = options.sweepIntervalMs ?? this.idleTimeoutMs;
      if (!Number.isFinite(interval) || interval <= 0) {
        throw new RangeError(`sweepIntervalMs must be a positive number, got ${String(interval)}`);
      }
      this.sweepTimer = setInterval(() => {
        void this.sweep();
      }, interval);
      this.sweepTimer.unref?.();
    }
  }

  /** Existing bot without creating one. */
  get(botId: BotId): PooledBot | undefined {
    const state = this.bots.get(botId);
    return state ? this.toPooledBot(state) : undefined;
  }

  /** Live bot ids (bots are created lazily on first use). */
  ids(): BotId[] {
    return [...this.bots.keys()];
  }

  async getOrCreate(botId: BotId): Promise<PooledBot> {
    const existing = this.bots.get(botId);
    if (existing) {
      existing.lastUsedAt = this.now();
      return this.toPooledBot(existing);
    }
    const inflight = this.pending.get(botId);
    if (inflight) return inflight;

    const creation = (async (): Promise<PooledBot> => {
      const session = await this.createSession(botId);
      const state: PooledBotState = {
        botId,
        session,
        running: session.isRunning,
        unsubscribe: () => {},
        lastUsedAt: this.now(),
      };
      state.unsubscribe = session.subscribe((event) => {
        state.lastUsedAt = this.now();
        if (event.type === "turn.state" && event.botId === botId) {
          state.running = event.state !== "idle";
        }
        if (roomScopedChat(event)) return;
        this.emit(botId, event);
      });
      this.bots.set(botId, state);
      return this.toPooledBot(state);
    })();

    this.pending.set(botId, creation);
    try {
      return await creation;
    } finally {
      this.pending.delete(botId);
    }
  }

  /** Subscribe to every event of every bot in the pool. */
  subscribe(listener: (botId: BotId, event: ServerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async dispose(botId: BotId): Promise<void> {
    const inflight = this.pending.get(botId);
    if (inflight) {
      try {
        await inflight;
      } catch {
        // A failed creation has nothing to dispose.
        return;
      }
    }
    const state = this.bots.get(botId);
    if (!state) return;
    this.bots.delete(botId);
    state.unsubscribe();
    await state.session.dispose();
  }

  async disposeAll(): Promise<void> {
    this.shutdown();
    const ids = new Set<BotId>([...this.bots.keys(), ...this.pending.keys()]);
    await Promise.all([...ids].map((botId) => this.dispose(botId)));
  }

  /** Evict sessions which have been idle long enough and have no durable work. */
  async sweep(): Promise<void> {
    if (this.idleTimeoutMs === 0) return;
    const cutoff = this.now() - this.idleTimeoutMs;
    for (const state of [...this.bots.values()]) {
      // Recheck after each awaited disposal: a later session may have received work meanwhile.
      if (this.bots.get(state.botId) !== state) continue;
      if (state.lastUsedAt > cutoff || state.running || state.session.isRunning) continue;
      if (this.activeJobs(state.botId) !== 0 || state.session.compacting) continue;
      if (state.session.hasPendingJobResults?.() === true) continue;
      if (this.hasQueuedInbox(state.botId) || this.hasPendingApproval(state.botId)) continue;
      if (this.isSpeakingInRoom(state.botId)) continue;
      await this.dispose(state.botId);
      this.evictionsSinceBoot += 1;
      this.onEviction(state.botId);
    }
  }

  /** Runtime counters used by the health endpoint. */
  stats(): { pooledBots: number; liveSessions: number; evictionsSinceBoot: number } {
    return {
      pooledBots: this.bots.size,
      liveSessions: this.bots.size,
      evictionsSinceBoot: this.evictionsSinceBoot,
    };
  }

  /** Stop the unref'd timer before shutdown. */
  shutdown(): void {
    if (this.sweepTimer !== undefined) clearInterval(this.sweepTimer);
  }

  private emit(botId: BotId, event: ServerEvent): void {
    for (const listener of this.listeners) listener(botId, event);
  }

  private toPooledBot(state: PooledBotState): PooledBot {
    return {
      botId: state.botId,
      session: state.session,
      busyState: (): BusyState => ({
        running: state.running || state.session.isRunning,
        activeJobs: this.activeJobs(state.botId),
        compacting: state.session.compacting,
      }),
    };
  }
}
