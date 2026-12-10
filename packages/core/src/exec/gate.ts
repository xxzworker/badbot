import { randomUUID } from "node:crypto";
import type { ApprovalId, SecuritySettings, ServerEvent } from "@pibot/protocol";
import { touchesSecretFiles } from "./child-env.js";
import { commandForms } from "./command-normalize.js";
import {
  ApprovalsRepo,
  type ApprovalDecision,
  type Approval,
} from "../store/approvals-repo.js";
import { onAbort, throwIfAborted, userAbortError } from "../abort.js";
import { cardRoomFor, type PendingScope } from "../rooms/turn-context.js";

export interface ApprovalGateOptions {
  repo: ApprovalsRepo;
  security: () => Pick<SecuritySettings, "approvalMode" | "dangerousCommands">;
  /** pibot's data dir: commands that reach into it always ask, unless approvals are off. */
  dataDir?: string;
  onEvent?: (event: ServerEvent) => void;
  now?: () => number;
  /** Suffix the card reason (e.g. which bot asked for this turn). */
  reasonAnnotator?: (botId: string, reason: string) => string;
  /** True while the bot's own turn runs; a background helper's card must not leave it "running". */
  isRunning?: (botId: string) => boolean;
}

interface PendingApproval {
  botId: string;
  allowChat: boolean;
  /** The group turn that raised the card; absent for a private turn. */
  roomId: string | undefined;
  /** The event that opened the card, replayed by history so a reopened page can still answer it. */
  request: Extract<ServerEvent, { type: "approval.request" }>;
  settle: (decision: "allow" | "deny" | "skipped") => void;
}

/** The owner's answer on a card; allow-chat also stops asking this bot until forget(). */
export type ApprovalResponse = ApprovalDecision | "allow-chat";

/** Tool error the model sees for a card the owner moved past. */
export const APPROVAL_SKIPPED_ERROR = "没有执行：确认卡已过期，主人在确认前发来了新消息或停止了这一轮。需要的话可以重新提出。";

/**
 * Tool error the model sees for a card the owner denied. Spelled out because a bare "denied" left the
 * model retrying, or doing the same thing another way: a script file, ssh, an MCP tool, the browser.
 */
export const APPROVAL_DENIED_ERROR =
  "没有执行：主人拒绝了这一步。不要重试，也不要换写法、换工具或换通道（脚本文件、shell、ssh、MCP、浏览器）去做同一件事，不要再弹确认或再问；之前说过正在做或会做这件事的，用一句话更正。";

function approvalActivity(botId: string, activity: "waiting_approval" | null): ServerEvent {
  return {
    type: "bot.activity",
    botId,
    activity:
      activity === null
        ? null
        : { kind: "waiting_approval", label: "等待你确认", since: Date.now() },
  };
}

function regexPattern(entry: string): RegExp | undefined {
  if (!entry.startsWith("/") || entry.length < 2) return undefined;
  const closing = entry.lastIndexOf("/");
  if (closing <= 0) return undefined;
  const source = entry.slice(1, closing);
  const flags = entry.slice(closing + 1);
  if (source === "" || !/^[dgimsuvy]*$/.test(flags)) return undefined;
  try {
    return new RegExp(source, flags);
  } catch {
    return undefined;
  }
}

/**
 * Shell features that build the real command only at run time, so no list entry can see it:
 * $IFS as a separator, ANSI-C quoting, eval, a variable or substitution as the command name,
 * rm with a variable argument, and anything piped into a shell (curl, wget, base64 -d alike).
 * The normalizer is a guard against accidents, not a shell; these go to the owner instead.
 */
const OPAQUE_COMMAND = [
  /\$\{?IFS\b/,
  /(?:^|[\s;&|(`])eval\b/,
  /(?:^|&&|\|\||[;|&\n(`])\s*\$[A-Za-z_{(]/,
  /(?:^|[\s;&|(`])rm\s[^;&|\n]*\$/,
  /\|\s*(?:\S*\/)?(?:ba|z|da|k|c|tc|fi)?sh\b/,
];

/** Match the settings syntax: plain entries are substrings, /.../ entries regexes. */
export function commandNeedsApproval(command: string, dangerousCommands: readonly string[]): boolean {
  // An empty list means the owner wants no cards at all.
  if (dangerousCommands.length > 0) {
    // Quotes are dropped first so `| ba''sh` reads as `| bash`; ANSI-C quoting needs them, so it checks the original.
    const unquoted = command.replace(/['"]/g, "");
    if (command.includes("$'") || OPAQUE_COMMAND.some((pattern) => pattern.test(unquoted))) return true;
  }
  return commandForms(command).some((form) =>
    dangerousCommands.some((entry) => {
      const regex = regexPattern(entry);
      if (regex === undefined) return entry !== "" && form.includes(entry);
      regex.lastIndex = 0;
      return regex.test(form);
    }),
  );
}

function approvalEvent(
  approval: Approval,
  allowChat: boolean,
  roomId: string | undefined,
): Extract<ServerEvent, { type: "approval.request" }> {
  return {
    type: "approval.request",
    approvalId: approval.id,
    botId: approval.botId,
    command: approval.command,
    reason: approval.reason,
    allowChat,
    ...(roomId !== undefined ? { roomId } : {}),
  };
}

export class ApprovalGate {
  private readonly repo: ApprovalsRepo;
  private readonly security: () => Pick<SecuritySettings, "approvalMode" | "dangerousCommands">;
  private readonly dataDir: string | undefined;
  private readonly onEvent: (event: ServerEvent) => void;
  private readonly now: () => number;
  private readonly pending = new Map<ApprovalId, PendingApproval>();
  /** Bots the owner answered "allow for this chat"; in memory only. */
  private readonly trusted = new Set<string>();
  private readonly reasonAnnotator: ((botId: string, reason: string) => string) | undefined;
  private readonly isRunning: ((botId: string) => boolean) | undefined;

  constructor(options: ApprovalGateOptions) {
    this.repo = options.repo;
    this.security = options.security;
    this.dataDir = options.dataDir;
    this.onEvent = options.onEvent ?? (() => undefined);
    this.now = options.now ?? Date.now;
    this.reasonAnnotator = options.reasonAnnotator;
    this.isRunning = options.isRunning;
  }

  /**
   * Resolve rows left by a previous process before any session can wait on them: the turn that
   * waited is gone, so the card has expired and its command never runs.
   */
  recoverAfterRestart(): number {
    const pending = this.repo.listPending();
    let resolved = 0;
    for (const approval of pending) {
      if (this.repo.timeout(approval.id, this.now())) {
        resolved += 1;
        this.onEvent({ type: "approval.resolved", approvalId: approval.id, decision: "skipped" });
      }
    }
    return resolved;
  }

  /** Cards still waiting for the owner, as the events that opened them; oldest first. */
  openRequests(): Array<Extract<ServerEvent, { type: "approval.request" }>> {
    return [...this.pending.values()].map((pending) => pending.request);
  }

  /** Human response from the WebSocket card. Returns false for an already settled id. */
  resolve(id: ApprovalId, response: ApprovalResponse): boolean {
    const decision: ApprovalDecision = response === "deny" ? "deny" : "allow";
    const pending = this.pending.get(id);
    if (pending === undefined || !this.repo.resolve(id, decision)) return false;
    if (response === "allow-chat" && pending.allowChat) this.trusted.add(pending.botId);
    this.pending.delete(id);
    pending.settle(decision);
    this.onEvent({ type: "approval.resolved", approvalId: id, decision });
    this.onEvent(approvalActivity(pending.botId, null));
    this.onEvent(this.afterCard(pending.botId));
    return true;
  }

  /**
   * Expire open cards of a bot without running anything: the owner sent a new message or stopped
   * the turn instead of answering. A card does not time out on its own, so this is how a turn
   * stuck on one moves on. Stored as "deny" (the table has no expired status).
   * `scope` "private": the owner wrote in the private chat, so a card the group is waiting on
   * stays open; "all" (the default, and what a stop means) settles everything.
   */
  skipPending(botId: string, scope: PendingScope = "all"): number {
    return this.expire(
      (pending) => pending.botId === botId && (scope === "all" || pending.roomId === undefined),
    );
  }

  /** The owner wrote in this group (or it was reset): every card its turns raised expires. */
  skipRoom(roomId: string): number {
    return this.expire((pending) => pending.roomId === roomId);
  }

  private expire(match: (pending: PendingApproval) => boolean): number {
    const bots = new Set<string>();
    let skipped = 0;
    for (const [id, pending] of this.pending) {
      if (!match(pending)) continue;
      this.pending.delete(id);
      if (!this.repo.resolve(id, "deny")) continue;
      pending.settle("skipped");
      this.onEvent({ type: "approval.resolved", approvalId: id, decision: "skipped" });
      bots.add(pending.botId);
      skipped += 1;
    }
    for (const botId of bots) {
      this.onEvent(approvalActivity(botId, null));
      this.onEvent(this.afterCard(botId));
    }
    return skipped;
  }

  /** The turn state once a card is settled: back to running only if the bot's turn still is. */
  private afterCard(botId: string): ServerEvent {
    const running = this.isRunning?.(botId) ?? true;
    return { type: "turn.state", botId, state: running ? "running" : "idle" };
  }

  /** The bot's chat was reset: ask again. */
  forget(botId: string): void {
    this.trusted.delete(botId);
  }

  /** True while an open card is blocking this bot (a background job's helper may be the caller). */
  isWaiting(botId: string): boolean {
    for (const pending of this.pending.values()) {
      if (pending.botId === botId) return true;
    }
    return false;
  }

  /** Wait for the owner before executing a command. A denied command never reaches the runner. */
  async ensure(botId: string, command: string, reason?: string, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    const security = this.security();
    // "off" is the owner's explicit full access: no card at all, secret files included.
    if (security.approvalMode === "off") return;
    if (touchesSecretFiles(command, this.dataDir)) {
      await this.waitForDecision(botId, command, "命令会读取 BadBot 的私密文件", false, signal);
      return;
    }
    if (this.trusted.has(botId)) return;
    const dangerous = commandNeedsApproval(command, security.dangerousCommands);
    if (!dangerous && security.approvalMode !== "every") return;
    await this.waitForDecision(
      botId,
      command,
      reason ?? (dangerous ? "危险命令需要确认" : "已设为每条命令都要确认"),
      true,
      signal,
    );
  }

  /** Ask regardless of dangerousCommands (MCP mutating tools); still off in "off" mode. */
  async ensureAlways(botId: string, command: string, reason: string, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    if (this.security().approvalMode === "off" || this.trusted.has(botId)) return;
    await this.waitForDecision(botId, command, reason, true, signal);
  }

  /** True when the owner wants a card for every action ("every" mode, not allowed for this chat). */
  asksEveryAction(botId: string): boolean {
    return this.security().approvalMode === "every" && !this.trusted.has(botId);
  }

  private async waitForDecision(
    botId: string,
    command: string,
    reason: string,
    allowChat = true,
    signal?: AbortSignal,
  ): Promise<void> {
    const id = randomUUID();
    // A background task started in a group raises its card there, not in the private chat.
    const roomId = cardRoomFor(botId);
    const annotated = this.reasonAnnotator?.(botId, reason) ?? reason;
    const approval = this.repo.create({ id, botId, command, reason: annotated, createdAt: this.now() });
    const request = approvalEvent(approval, allowChat, roomId);
    this.onEvent(request);
    this.onEvent(approvalActivity(botId, "waiting_approval"));
    this.onEvent({ type: "turn.state", botId, state: "waiting_approval" });
    // No timer: the card waits until the owner answers, writes something else, or stops the turn.
    let detach = (): void => undefined;
    const decision = await new Promise<"allow" | "deny" | "skipped">((settle) => {
      this.pending.set(id, { botId, allowChat, roomId, request, settle });
      // The owner stopped the turn: settle the card now, so the tool (and pi's abort) returns
      // immediately. Stored as "deny" like skipPending: a late "allow" must not run a command
      // from a stopped turn.
      detach = onAbort(signal, () => {
        if (!this.pending.delete(id)) return;
        this.repo.resolve(id, "deny");
        settle("skipped");
        this.onEvent({ type: "approval.resolved", approvalId: id, decision: "skipped" });
        this.onEvent(approvalActivity(botId, null));
        this.onEvent(this.afterCard(botId));
      });
    }).finally(() => {
      detach();
    });
    if (decision === "allow") return;
    if (decision === "deny") throw new Error(APPROVAL_DENIED_ERROR);
    throw userAbortError(APPROVAL_SKIPPED_ERROR);
  }
}

export function createApprovalGate(options: ApprovalGateOptions): ApprovalGate {
  return new ApprovalGate(options);
}
