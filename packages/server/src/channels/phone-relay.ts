import type { Attachment, ServerEvent } from "@pibot/protocol";
import { eventRoomId, isProactiveOrigin } from "@pibot/core";
import { describeError } from "../errors.js";

export interface PhoneHost {
  /** Bound bot and whether the channel is on. Read on demand, never cached. */
  binding(): { enabled: boolean; botId: string | null };
  /** The only place the "where to send" rule lives. */
  targets(): string[];
  sendReply(chatIds: string[], text: string, attachments: Attachment[] | undefined): Promise<void>;
  sendApproval(chatIds: string[], event: Extract<ServerEvent, { type: "approval.request" }>): Promise<void>;
  sendAsk(chatIds: string[], event: Extract<ServerEvent, { type: "ask.request" }>): Promise<void>;
  /** The outbound error the channel currently shows, if any (persisted or in memory). */
  outboundError(): string | undefined;
  /** Set the outbound error; undefined clears it. */
  setOutboundError(message: string | undefined): void;
  log?: { warn(fields: Record<string, unknown>, message: string): void } | undefined;
}

/**
 * Shared phone-channel relay: tracks turns initiated from the phone, routes replies and cards
 * through a serial outbound queue, and maintains sticky-but-recoverable outbound errors.
 */
export class PhoneRelay {
  private readonly host: PhoneHost;
  private readonly turns = new Set<string>();
  private tail: Promise<void> = Promise.resolve();

  constructor(host: PhoneHost) {
    this.host = host;
  }

  /** Call only after sendInbound returned ok. */
  markInbound(botId: string): void {
    this.turns.add(botId);
  }

  /** Event router. Returns synchronously for unhandled event types without reading settings. */
  handleServerEvent(event: ServerEvent): void {
    if (event.type === "turn.state") {
      // Settled now, not in the send queue: behind a slow send, an old turn's idle would clear the
      // mark a new phone message just set, and that turn's answer would never be sent.
      if (event.state === "idle" && eventRoomId(event) === undefined) {
        this.turns.delete(event.botId);
      }
      return;
    }
    if (event.type === "approval.request") {
      this.runTask(event.type, async () => {
        const chatIds = this.activeTargets(event.botId);
        if (chatIds === undefined) return false;
        await this.host.sendApproval(chatIds, event);
        return true;
      });
      return;
    }
    if (event.type === "ask.request") {
      this.runTask(event.type, async () => {
        const chatIds = this.activeTargets(event.botId);
        if (chatIds === undefined) return false;
        await this.host.sendAsk(chatIds, event);
        return true;
      });
      return;
    }
    if (event.type === "message.end") {
      const fromPhone = this.turns.has(event.botId);
      this.runTask(event.type, async () => {
        if (event.message.role !== "assistant") return false;
        if (event.message.text.trim() === "" && (event.message.attachments?.length ?? 0) === 0) return false;
        if (eventRoomId(event) !== undefined) return false;
        if (!isProactiveOrigin(event.message.origin) && !fromPhone) return false;
        const chatIds = this.activeTargets(event.botId);
        if (chatIds === undefined) return false;
        await this.host.sendReply(chatIds, event.message.text, event.message.attachments);
        return true;
      });
    }
  }

  /** Serial queue for any other outbound work (notices, command replies). Errors go to setOutboundError. */
  enqueue(label: string, task: () => Promise<void>): void {
    this.runTask(label, async () => {
      await task();
      return true;
    });
  }

  async flush(): Promise<void> {
    await this.tail;
  }

  private activeTargets(eventBotId: string): string[] | undefined {
    const { enabled, botId } = this.host.binding();
    if (!enabled || botId === null || eventBotId !== botId) return undefined;
    const chatIds = this.host.targets();
    return chatIds.length > 0 ? chatIds : undefined;
  }

  private runTask(label: string, task: () => Promise<boolean>): void {
    this.tail = this.tail.then(async () => {
      try {
        const sent = await task();
        // Recovers an error left by an earlier process too: the host reports what it shows.
        if (sent && this.host.outboundError() !== undefined) this.safeSetError(undefined);
      } catch (error: unknown) {
        const message = describeError(error);
        this.host.log?.warn({ event: label, err: message }, "phone relay outbound failed");
        this.safeSetError(message);
      }
    });
  }

  private safeSetError(message: string | undefined): void {
    try {
      this.host.setOutboundError(message);
    } catch {
      // Settings store may already be closed during shutdown.
    }
  }
}
