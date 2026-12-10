import { defineTool } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import type { BotId, HandoverId, ServerEvent } from "@pibot/protocol";
import { Type } from "typebox";
import { abortable, onAbort, throwIfAborted, userAbortError } from "../abort.js";
import { cardRoomFor } from "../rooms/turn-context.js";
import { textToolResult } from "./result.js";

/**
 * hand_over_browser: a browser helper hands the browser to the owner for one step only a person can
 * do (sign in, a code, a captcha it could not pass, a payment confirmation) and waits until the
 * owner hands it back. It works on pibot's own browser screen (browser-display.ts on the server).
 */
export const HAND_OVER_BROWSER_TOOL_NAME = "hand_over_browser";
export const HANDOVER_INSTRUCTION_MAX = 80;
/** Signing in or finding a phone takes a while; the helper waits this long before giving up. */
export const HANDOVER_TIMEOUT_MS = 30 * 60_000;
export const HANDOVER_RETURNED_TEXT = "主人已经做完那一步并交还了浏览器，原任务还没完成。先看页面现在的样子（browser_snapshot），再接着做剩下的部分。";
export const HANDOVER_CANCELLED_TEXT = "主人不接手这一步。停下，报告卡在哪个网站的哪一步。";
export const HANDOVER_TIMEOUT_ERROR = "主人 30 分钟内没有接手。停下，报告卡在哪个网站的哪一步。";
export const HANDOVER_SKIPPED_ERROR = "主人停止了这个任务，没有接手。";
export const HANDOVER_IN_ROOM_ERROR = "群聊里不能把浏览器交给主人：停下，报告卡在哪一步，让主人在私聊里处理。";
export const HANDOVER_BUSY_ERROR = "浏览器已经交给主人了，等那一步做完再交。";

export interface OpenHandover {
  handoverId: HandoverId;
  /** Absent when the owner took the browser without a helper's request. */
  botId?: BotId;
  instruction: string;
}

interface PendingHandover extends OpenHandover {
  timer: NodeJS.Timeout;
  settle: (result: "returned" | "cancelled" | "timeout" | "skipped") => void;
}

function handoverActivity(botId: BotId, waiting: boolean): ServerEvent {
  return {
    type: "bot.activity",
    botId,
    activity: waiting ? { kind: "waiting_input", label: "等你在浏览器里操作", since: Date.now() } : null,
  };
}

/** One browser on the server, so at most one hand-over is open at a time. */
export class BrowserHandoverGate {
  private readonly onEvent: (event: ServerEvent) => void;
  private readonly timeoutMs: number;
  private open: PendingHandover | undefined;
  private readonly ownerListeners = new Set<(held: boolean) => void | Promise<void>>();
  private ownerDone: Promise<void> = Promise.resolve();
  private turns = 0;

  constructor(options: { onEvent?: (event: ServerEvent) => void; timeoutMs?: number } = {}) {
    this.onEvent = options.onEvent ?? (() => undefined);
    this.timeoutMs = options.timeoutMs ?? HANDOVER_TIMEOUT_MS;
  }

  /** The open hand-over, while the owner holds the browser. */
  current(): OpenHandover | undefined {
    if (this.open === undefined) return undefined;
    const { handoverId, botId, instruction } = this.open;
    return { handoverId, ...(botId !== undefined ? { botId } : {}), instruction };
  }

  /** The owner took the browser from the screen (「我来」) rather than a helper handing it over. */
  ownerHolds(): boolean {
    return this.open !== undefined && this.open.botId === undefined;
  }

  /** Owner turns finished so far: a helper that saw fewer acts on a page the owner may have changed. */
  get ownerTurns(): number {
    return this.turns;
  }

  /** Internal lifecycle only: an owner turn creates no chat card or bot activity. */
  onOwnerHold(listener: (held: boolean) => void | Promise<void>): () => void {
    this.ownerListeners.add(listener);
    return () => { this.ownerListeners.delete(listener); };
  }

  /** The owner takes the browser; a helper's open hand-over already gave it to them, so that stays. */
  async take(): Promise<void> {
    if (this.open !== undefined) return;
    const handoverId = randomUUID();
    this.ownerDone = new Promise<void>((done) => {
      const timer = setTimeout(() => this.finish(handoverId, "timeout"), this.timeoutMs);
      this.open = { handoverId, instruction: "", timer, settle: () => done() };
    });
    await Promise.all([...this.ownerListeners].map((listener) => listener(true)));
  }

  /** Resolves once the owner is not holding the browser. */
  async waitForOwner(signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    while (this.ownerHolds()) await abortable(this.ownerDone, signal);
  }

  /** Blocks until the owner hands the browser back or declines. Throws on timeout, skip or abort. */
  async handOver(input: { botId: BotId; handoverId: HandoverId; instruction: string; signal?: AbortSignal }): Promise<"returned" | "cancelled"> {
    const { botId, handoverId, instruction, signal } = input;
    throwIfAborted(signal);
    if (cardRoomFor(botId) !== undefined) throw new Error(HANDOVER_IN_ROOM_ERROR);
    if (this.open !== undefined) throw new Error(HANDOVER_BUSY_ERROR);
    this.onEvent({ type: "browser.handover", handoverId, botId, instruction });
    this.onEvent(handoverActivity(botId, true));
    let detach = (): void => undefined;
    const result = await new Promise<"returned" | "cancelled" | "timeout" | "skipped">((settle) => {
      const timer = setTimeout(() => this.finish(handoverId, "timeout"), this.timeoutMs);
      this.open = { handoverId, botId, instruction, timer, settle };
      detach = onAbort(signal, () => this.finish(handoverId, "skipped"));
    }).finally(() => {
      detach();
    });
    if (result === "returned" || result === "cancelled") return result;
    if (result === "skipped") throw userAbortError(HANDOVER_SKIPPED_ERROR);
    throw new Error(HANDOVER_TIMEOUT_ERROR);
  }

  /** The owner's answer from the card or the screen page. False if nothing by that id is open. */
  resolve(handoverId: HandoverId, decision: "returned" | "cancelled"): boolean {
    return this.finish(handoverId, decision);
  }

  private finish(handoverId: HandoverId, decision: "returned" | "cancelled" | "timeout" | "skipped"): boolean {
    const open = this.open;
    if (open === undefined || open.handoverId !== handoverId) return false;
    this.open = undefined;
    clearTimeout(open.timer);
    this.onEvent({ type: "browser.handover.resolved", handoverId, decision });
    if (open.botId !== undefined) this.onEvent(handoverActivity(open.botId, false));
    else {
      this.turns++;
      for (const listener of this.ownerListeners) listener(false);
    }
    open.settle(decision);
    return true;
  }
}

export function createBrowserHandoverGate(options: { onEvent?: (event: ServerEvent) => void; timeoutMs?: number } = {}): BrowserHandoverGate {
  return new BrowserHandoverGate(options);
}

const handOverSchema = Type.Object({
  instruction: Type.String({ description: "给主人看的一句话：要在浏览器里做什么，如「登录 GitHub」「输入短信验证码」" }),
});

export function createHandOverBrowserTool(deps: { botId: BotId; gate: Pick<BrowserHandoverGate, "handOver"> }) {
  return defineTool({
    name: HAND_OVER_BROWSER_TOOL_NAME,
    label: "交给主人",
    description:
      "把浏览器交给主人做一步只有人能做的事：登录、两步验证或短信验证码、你试过仍过不去的验证码、扫码、付款确认。" +
      "主人在画面上做完点交还，你会收到结果，接着做。先把页面停在要做的那一步；instruction 只写一句给主人看的话。" +
      "能用 browser_secure_fill 填的密码不要交给主人。",
    parameters: handOverSchema,
    async execute(toolCallId, params, signal) {
      throwIfAborted(signal);
      const instruction = params.instruction.trim().replace(/\s+/g, " ");
      if (instruction === "" || instruction.length > HANDOVER_INSTRUCTION_MAX) {
        throw new Error(`instruction 不能为空，且不超过 ${String(HANDOVER_INSTRUCTION_MAX)} 字。`);
      }
      const decision = await deps.gate.handOver({
        botId: deps.botId,
        handoverId: toolCallId,
        instruction,
        ...(signal !== undefined ? { signal } : {}),
      });
      return textToolResult(decision === "returned" ? HANDOVER_RETURNED_TEXT : HANDOVER_CANCELLED_TEXT);
    },
  });
}
