import { randomUUID } from "node:crypto";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Attachment, BotActivity, BotId, ServerEvent } from "@pibot/protocol";
import { ASK_FOLLOWUP_PREFIX, clipText } from "../follow-up.js";
import { roomTurnFor } from "../rooms/turn-context.js";
import {
  resolveImageAttachments,
  type AttachFileDeps,
  type ImageRef,
} from "../tools/attach-file.js";
import { textToolResult } from "../tools/result.js";
import { AskStore, asksPath, type StoredAsk } from "./store.js";

export const ASK_BOT_TOOL_NAME = "ask_bot";
/** A question and its answer are one hop; a chain may carry three before it must stop. */
export const ASK_BOT_MAX_HOPS = 3;
/** Questions a bot may have in flight at once. */
export const ASK_BOT_MAX_PENDING = 3;
/** A question still unanswered after this long gets one visible reminder in the asker's chat. */
export const ASK_BOT_REMIND_MS = 10 * 60_000;

export const ASK_BOT_PROMPT_SECTION = [
  "用 ask_bot 找别的助手：priority=true 立刻叫醒并等回复（派活、提问、交接、停下、计划变更），false 留到下次醒来（告知、道谢、收到），不确定用 true。只为用户目标发；未经用户要求不要群发，需群发先问。别原样转发用户话；写清背景（对方看不到聊天）、改哪些文件、做到什么算完、交回什么。true 的回复自动送达，发完先做别的，别在回复里等。",
  "收到「[来自 某某 的消息]」时，那是另一个助手在找你，不是用户：这一轮的最终回复会自动送回给它，用户在这里只看到一条折叠的往来。做成了用户关心的事（完成一步、卡住、改了计划）时，另用 message_user 跟用户说一两句；只是回答对方、没有新结果，就不用打扰用户。",
].join("\n");

export interface AskBotTarget {
  id: BotId;
  name: string;
  /** Persona used for the teammate summary in the system prompt. */
  description?: string;
}

export interface AskBotRuntimeOptions {
  dataDir: string;
  listBots: () => AskBotTarget[];
  /** Inject a fenced bot message into the target's own direct conversation. */
  deliver: (input: {
    botId: BotId;
    text: string;
    fromBotId: BotId;
    attachments?: Attachment[];
    /** Answer coming back to the bot that asked; it already paid for this round trip. */
    reply?: boolean;
  }) => Promise<void>;
  /** Hand a note to the asker's next turn in the group it asked from; the room counts it as relay traffic. */
  deliverToRoom?: (input: { roomId: string; botId: BotId; text: string }) => Promise<void>;
  /** Visible system row without starting a turn. */
  notice: (botId: BotId, text: string) => void | Promise<void>;
  /** Persist a note on the target's session without starting a turn (priority=false). */
  leaveNote?: (botId: BotId, text: string, attachments?: Attachment[]) => Promise<void>;
  /** Workspace and media locations used to resolve images in an ask. */
  media?: AttachFileDeps;
  /** One-line status on the asker while a question is still open. */
  onStatus?: (botId: BotId, activity: BotActivity | null) => void;
  /** True while this bot's own turn is running; skip overlaying a wait line. */
  isBusy?: (botId: BotId) => boolean;
  now?: () => number;
  newId?: () => string;
}

interface ActiveReply {
  ask: StoredAsk;
  replyText: string;
}

/** A fenced message handed to a bot, with the chain hop it carries. */
interface BotDelivery {
  text: string;
  hop: number;
  askId?: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNoReply(text: string): boolean {
  return /^NO_REPLY[.!。！]?$/i.test(text.trim());
}

/**
 * 1:1 asks between bots (M2.6). A tool call persists the question, hands it to the target's
 * conversation as a queued follow-up and returns at once; the target's last assistant message
 * is routed back to the asker as another follow-up. Correlation is by the exact fenced inbound
 * text, so a session can be replaced between the ask and the answer.
 */
export class AskBotRuntime {
  private readonly store: AskStore;
  private readonly options: AskBotRuntimeOptions;
  private readonly now: () => number;
  private readonly newId: () => string;
  private asks: StoredAsk[];
  private readonly active = new Map<BotId, ActiveReply>();
  private readonly deliveries = new Map<BotId, BotDelivery[]>();
  /** Hop of the bot-origin message currently driving this bot's turn (0 = owner). */
  private readonly inboundHop = new Map<BotId, number>();
  /** Latest activity of each bot, used to show the target's live step on the asker. */
  private readonly activity = new Map<BotId, BotActivity | null>();
  private readonly lastWaitLabel = new Map<BotId, string>();

  constructor(options: AskBotRuntimeOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? ((): string => randomUUID());
    this.store = new AskStore(asksPath(options.dataDir));
    this.asks = this.store.load();
  }

  createTool(selfBotId: BotId) {
    const runtime = this;
    return defineTool({
      name: ASK_BOT_TOOL_NAME,
      label: "询问机器人",
      description: this.toolDescription(),
      parameters: Type.Object({
        bot: Type.String({ description: "目标机器人的 id 或名字" }),
        message: Type.String({ description: "要说的话，带上对方需要知道的背景" }),
        priority: Type.Boolean({
          description:
            "true：立刻叫醒对方并等回复（任务、提问、交接、停下、计划有变），消息和回复两边聊天都可见。false：只留给它下次醒来再看（告知、道谢、收到），只交给对方模型，对方聊天里看不到。不确定就用 true。",
        }),
        images: Type.Optional(
          Type.Array(
            Type.Object({
              path: Type.String({ description: "工作区图片路径，或本聊天里已有的媒体链接" }),
              alt: Type.Optional(Type.String({ description: "图片说明，默认用文件名" })),
            }),
            { description: "最多 4 张图片，只有一对一聊天能发" },
          ),
        ),
      }),
      async execute(_toolCallId, params) {
        const result = await runtime.ask(
          selfBotId,
          params.bot,
          params.message,
          params.priority,
          params.images,
        );
        if (!params.priority) {
          return textToolResult(
            `已留给 ${result.target.name}，等它下次醒来会看到，先继续你手上的事。`,
          );
        }
        return textToolResult(
          `已发给 ${result.target.name}。它的回复会作为后续消息自动送达，先继续你手上的事，不要在这里等。`,
        );
      },
    });
  }

  async ask(
    selfBotId: BotId,
    targetRaw: string,
    message: string,
    priority = true,
    imageRefs?: ImageRef[],
  ): Promise<{ target: AskBotTarget; ask?: StoredAsk }> {
    return await this.runtimeAsk(selfBotId, targetRaw, message, priority, imageRefs);
  }

  /** Close asks this bot is in; return peers it messaged with priority (not recursive). */
  abortFor(botId: BotId): BotId[] {
    const peers = [
      ...new Set(this.asks.filter((ask) => ask.askerBotId === botId).map((ask) => ask.targetBotId)),
    ];
    this.failInvolving(botId);
    return peers;
  }

  /**
   * Withdraw the priority questions this bot sent (stop_job all); questions it is answering stay
   * open. Returns the bots that were asked, so their turns can be stopped too.
   */
  cancelSent(botId: BotId): BotId[] {
    const sent = this.asks.filter((ask) => ask.askerBotId === botId);
    for (const ask of sent) this.withdraw(ask);
    return [...new Set(sent.map((ask) => ask.targetBotId))];
  }

  /** Bot whose priority question this turn is answering, if any. */
  currentAsker(botId: BotId): BotId | undefined {
    return this.active.get(botId)?.ask.askerBotId;
  }

  annotateReason(botId: BotId, reason: string): string {
    const asker = this.currentAsker(botId);
    if (asker === undefined) return reason;
    return `${reason}（由 ${this.nameOf(asker)} 请求）`;
  }

  listOpen(askerBotId: BotId): Array<{ targetBotId: BotId; targetName: string; question: string; createdAt: number }> {
    return this.asks
      .filter((ask) => ask.askerBotId === askerBotId)
      .map((ask) => ({
        targetBotId: ask.targetBotId,
        targetName: this.nameOf(ask.targetBotId),
        question: ask.question,
        createdAt: ask.createdAt,
      }));
  }

  /** Called for every session event of every bot (the server forwards the pool stream). */
  observe(botId: BotId, event: ServerEvent): void {
    if (event.type === "bot.activity") {
      this.activity.set(botId, event.activity);
      this.emitWaitsForTarget(botId);
      if (event.activity === null) this.emitWait(botId);
      return;
    }
    if (event.type === "message.start" && event.message.role === "user") {
      const delivery = this.takeDelivery(botId, event.message.text);
      if (delivery !== undefined) {
        // A second bot message reached pi before the first turn settled: close the
        // previous answer first so each fenced message gets its own reply.
        this.finalizeActive(botId);
        this.inboundHop.set(botId, delivery.hop);
        if (delivery.askId !== undefined) {
          const ask = this.asks.find((item) => item.id === delivery.askId);
          if (ask !== undefined) {
            this.active.set(botId, { ask, replyText: "" });
          }
        }
        return;
      }
      // The owner (or a wakeup/job) started this turn: the chain starts over.
      this.inboundHop.set(botId, 0);
      // A withdrawn ask keeps its answer slot until the turn that answers it settles; once a
      // different turn takes the bot, that slot can no longer belong to the question.
      const active = this.active.get(botId);
      if (active !== undefined && !this.asks.some((item) => item.id === active.ask.id)) {
        this.active.delete(botId);
      }
      return;
    }
    if (event.type === "message.end" && event.message.role === "assistant") {
      const active = this.active.get(botId);
      if (active !== undefined && event.message.text.trim() !== "") {
        active.replyText = event.message.text;
      }
      return;
    }
    if (event.type === "turn.state" && event.state === "idle") {
      this.finalizeActive(botId);
      this.inboundHop.delete(botId);
      this.emitWait(botId);
    }
  }

  /** Close asks a restart orphaned, telling each asker through a visible system row. */
  async recoverAfterRestart(): Promise<void> {
    if (this.asks.length === 0) return;
    const orphaned = [...this.asks];
    const askers = [...new Set(orphaned.map((ask) => ask.askerBotId))];
    this.asks = [];
    this.active.clear();
    this.deliveries.clear();
    this.lastWaitLabel.clear();
    for (const askerId of askers) this.emitWait(askerId);
    for (const ask of orphaned) {
      this.followUpAsker(
        ask,
        `服务重启，之前发给 ${this.nameOf(ask.targetBotId)} 的提问没有收到回复。`,
      );
    }
    this.persist();
  }

  private async runtimeAsk(
    selfBotId: BotId,
    targetRaw: string,
    message: string,
    priority: boolean,
    imageRefs?: ImageRef[],
  ): Promise<{ target: AskBotTarget; ask?: StoredAsk }> {
    const text = message.trim();
    if (text === "") throw new Error("问题不能为空");
    const target = this.resolveTarget(selfBotId, targetRaw);
    const images = await this.resolveImages(imageRefs);
    if (!priority) return await this.leaveMessage(selfBotId, target, text, images);
    const hop = (this.inboundHop.get(selfBotId) ?? 0) + 1;
    if (hop > ASK_BOT_MAX_HOPS) {
      throw new Error("转问链已经太长了，请直接回答，不要再转给别人。");
    }
    const pending = this.asks.filter((ask) => ask.askerBotId === selfBotId).length;
    if (pending >= ASK_BOT_MAX_PENDING) {
      throw new Error(`已有 ${String(ASK_BOT_MAX_PENDING)} 个提问在等回复，请稍后再问。`);
    }
    const roomId = roomTurnFor(selfBotId);
    const ask: StoredAsk = {
      id: this.newId(),
      askerBotId: selfBotId,
      targetBotId: target.id,
      question: text,
      hop,
      createdAt: this.now(),
      ...(roomId === undefined ? {} : { roomId }),
    };
    this.asks.push(ask);
    this.persist();
    this.emitWait(selfBotId);
    const inbound = `[来自 ${this.nameOf(selfBotId)} 的消息]\n${text}`;
    this.deliveriesOf(target.id).push({ text: inbound, hop, askId: ask.id });
    void Promise.resolve(this.notice(selfBotId, `已发给 ${target.name}，等它回复`)).catch(() => undefined);
    this.deliverSafely(
      {
        botId: target.id,
        text: inbound,
        fromBotId: selfBotId,
        ...(images.length > 0 ? { attachments: images } : {}),
      },
      (error) => {
        this.fail(ask, `${target.name} 没能收到你的提问（${errorText(error)}）。`);
      },
    );
    // Remind only; the answer may still come, so the question stays open.
    setTimeout(() => {
      if (!this.asks.some((item) => item.id === ask.id)) return;
      this.followUpAsker(
        ask,
        `${target.name} 已经 ${String(ASK_BOT_REMIND_MS / 60_000)} 分钟没回复你的问题「${clipText(ask.question, 40)}」`,
      );
    }, ASK_BOT_REMIND_MS).unref();
    return { target, ask };
  }

  private async leaveMessage(
    selfBotId: BotId,
    target: AskBotTarget,
    text: string,
    images: Attachment[],
  ): Promise<{ target: AskBotTarget }> {
    if (this.options.leaveNote === undefined) {
      throw new Error("这个会话还不支持留言");
    }
    const inbound = `[来自 ${this.nameOf(selfBotId)} 的消息]\n${text}`;
    try {
      await this.options.leaveNote(target.id, inbound, images.length > 0 ? images : undefined);
    } catch (error) {
      throw new Error(`${target.name} 没能收到你的留言（${errorText(error)}）`);
    }
    void Promise.resolve(this.notice(selfBotId, `已留给 ${target.name}`)).catch(() => undefined);
    return { target };
  }

  private async resolveImages(imageRefs: ImageRef[] | undefined): Promise<Attachment[]> {
    if (imageRefs === undefined || imageRefs.length === 0) return [];
    if (this.options.media === undefined) throw new Error("这个会话不能发送图片");
    return await resolveImageAttachments(this.options.media, imageRefs);
  }

  private failInvolving(botId: BotId): void {
    const involved = this.asks.filter((ask) => ask.askerBotId === botId || ask.targetBotId === botId);
    for (const ask of involved) {
      if (ask.askerBotId === botId) {
        this.withdraw(ask);
      } else {
        this.fail(
          ask,
          `${this.nameOf(botId)} 的运行被中止，没有回复你的问题「${clipText(ask.question, 40)}」`,
        );
      }
    }
  }

  private withdraw(ask: StoredAsk): void {
    this.closeAsk(ask, true);
    void this.notice(ask.askerBotId, `发给 ${this.nameOf(ask.targetBotId)} 的提问已取消`).catch(() => undefined);
  }

  /**
   * Forget an ask. A withdrawn ask keeps tracking the target's running turn (`keepReply`), so an
   * answer it still produces reaches the asker instead of vanishing in finalizeActive.
   */
  private closeAsk(ask: StoredAsk, keepReply = false): void {
    const index = this.asks.findIndex((item) => item.id === ask.id);
    if (index === -1) return;
    this.asks.splice(index, 1);
    this.removeDelivery(ask.targetBotId, ask.id);
    const active = this.active.get(ask.targetBotId);
    if (keepReply !== true && active !== undefined && active.ask.id === ask.id) {
      this.active.delete(ask.targetBotId);
    }
    this.persist();
    this.emitWait(ask.askerBotId);
  }

  private finalizeActive(botId: BotId): void {
    const active = this.active.get(botId);
    if (active === undefined) return;
    this.active.delete(botId);
    const ask = active.ask;
    const reply = active.replyText.trim();
    const targetName = this.nameOf(botId);
    if (reply === "" || isNoReply(reply)) {
      this.fail(ask, `${targetName} 没有回复你的问题「${clipText(ask.question, 40)}」`);
      return;
    }
    if (this.complete(ask)) {
      const text = `${ASK_FOLLOWUP_PREFIX}${targetName} 回复了你的问题「${clipText(ask.question, 40)}」：\n${reply}`;
      this.toAsker(ask, text, (error) => {
        void this.notice(ask.askerBotId, `${targetName} 的回复没能送达（${errorText(error)}）。`).catch(() => undefined);
      }, true);
      return;
    }
    // The question was withdrawn while the target was still answering (stop, cancel_sent):
    // keep the answer visible on the asker instead of dropping it.
    void this.notice(ask.askerBotId, `${targetName} 已经回复（提问已取消）：\n${reply}`).catch(
      () => undefined,
    );
  }

  private fail(ask: StoredAsk, text: string): void {
    const index = this.asks.findIndex((item) => item.id === ask.id);
    if (index === -1) return;
    this.closeAsk(ask);
    this.followUpAsker(ask, text);
  }

  private followUpAsker(ask: StoredAsk, text: string): void {
    this.toAsker(ask, `${ASK_FOLLOWUP_PREFIX}${text}`, () => {
      void this.notice(ask.askerBotId, text).catch(() => undefined);
    });
  }

  /**
   * Back where the question was asked: the group it came from, else the asker's own chat.
   * An answer carries the chain's hop, so the asker cannot pass it on forever.
   */
  private toAsker(ask: StoredAsk, text: string, onError: (error: unknown) => void, answer = false): void {
    const { roomId } = ask;
    const toRoom = this.options.deliverToRoom;
    if (roomId !== undefined && toRoom !== undefined) {
      try {
        void Promise.resolve(toRoom({ roomId, botId: ask.askerBotId, text })).catch(onError);
      } catch (error) {
        onError(error);
      }
      return;
    }
    if (answer) this.deliveriesOf(ask.askerBotId).push({ text, hop: ask.hop });
    this.deliverSafely(
      { botId: ask.askerBotId, text, fromBotId: ask.targetBotId, reply: true },
      onError,
    );
  }

  private complete(ask: StoredAsk): boolean {
    const index = this.asks.findIndex((item) => item.id === ask.id);
    if (index === -1) return false;
    this.asks.splice(index, 1);
    this.persist();
    this.emitWait(ask.askerBotId);
    return true;
  }

  private waitActivity(askerId: BotId): BotActivity | null {
    const pending = this.asks.filter((ask) => ask.askerBotId === askerId);
    if (pending.length === 0) return null;
    for (const ask of pending) {
      const live = this.activity.get(ask.targetBotId);
      if (live !== undefined && live !== null) {
        const name = this.nameOf(ask.targetBotId);
        return { kind: "waiting_bot", label: `等 ${name}：${live.label}`, since: live.since };
      }
    }
    const names = pending.map((ask) => this.nameOf(ask.targetBotId));
    const unique = [...new Set(names)];
    const label =
      unique.length === 1 ? `正在等 ${unique[0] ?? "对方"} 回复` : `正在等 ${unique.join("、")} 回复`;
    const first = pending[0];
    return { kind: "waiting_bot", label, since: first?.createdAt ?? this.now() };
  }

  private emitWait(askerId: BotId): void {
    if (this.options.onStatus === undefined) return;
    const pending = this.asks.some((ask) => ask.askerBotId === askerId);
    if (!pending && !this.lastWaitLabel.has(askerId)) return;
    if (pending && this.options.isBusy?.(askerId) === true) return;
    const next = this.waitActivity(askerId);
    const key = next === null ? "" : next.label;
    if (this.lastWaitLabel.get(askerId) === key) return;
    if (next === null) this.lastWaitLabel.delete(askerId);
    else this.lastWaitLabel.set(askerId, key);
    this.options.onStatus(askerId, next);
  }

  private emitWaitsForTarget(targetId: BotId): void {
    const askers = new Set(
      this.asks.filter((ask) => ask.targetBotId === targetId).map((ask) => ask.askerBotId),
    );
    for (const askerId of askers) this.emitWait(askerId);
  }

  private resolveTarget(selfBotId: BotId, raw: string): AskBotTarget {
    const query = raw.trim();
    if (query === "") throw new Error("请提供目标机器人");
    const bots = this.options.listBots();
    const exact = bots.find((bot) => bot.id === query || bot.name === query);
    if (exact !== undefined) {
      if (exact.id === selfBotId) throw new Error("不能问自己，直接把答案告诉用户。");
      return exact;
    }
    const lower = query.toLowerCase();
    const loose = bots.filter((bot) => bot.name.toLowerCase() === lower);
    if (loose.length === 1 && loose[0] !== undefined) {
      if (loose[0].id === selfBotId) throw new Error("不能问自己，直接把答案告诉用户。");
      return loose[0];
    }
    const available = bots
      .filter((bot) => bot.id !== selfBotId)
      .map((bot) => `${bot.id}(${bot.name})`)
      .join("、");
    throw new Error(available === "" ? "没有其他机器人可以问" : `没有找到机器人「${query}」。可选：${available}`);
  }

  private toolDescription(): string {
    const head =
      "把话交给另一个机器人（一对一）。只在对用户目标有用时才发；用户没要求不要群发（要群发先问用户）；不要把用户原话未经整理转发；像给同事发消息那样写，对方看不到你的聊天记录。priority=true 的回复稍后作为后续消息自动送达，发完先做别的事，不要在回复里等。images 里的图对方会像用户发的图一样直接看到。";
    return `${head}队友名单见提示词。`;
  }

  private nameOf(botId: BotId): string {
    return this.options.listBots().find((bot) => bot.id === botId)?.name ?? botId;
  }

  private deliveriesOf(botId: BotId): BotDelivery[] {
    let queue = this.deliveries.get(botId);
    if (queue === undefined) {
      queue = [];
      this.deliveries.set(botId, queue);
    }
    return queue;
  }

  private takeDelivery(botId: BotId, text: string): BotDelivery | undefined {
    const queue = this.deliveries.get(botId);
    if (queue === undefined) return undefined;
    const index = queue.findIndex((item) => item.text === text);
    if (index === -1) return undefined;
    const [item] = queue.splice(index, 1);
    if (queue.length === 0) this.deliveries.delete(botId);
    return item;
  }

  private removeDelivery(botId: BotId, askId: string): void {
    const queue = this.deliveries.get(botId);
    if (queue === undefined) return;
    const next = queue.filter((item) => item.askId !== askId);
    if (next.length === 0) this.deliveries.delete(botId);
    else this.deliveries.set(botId, next);
  }

  private notice(botId: BotId, text: string): Promise<void> {
    try {
      return Promise.resolve(this.options.notice(botId, text));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private deliverSafely(
    input: {
      botId: BotId;
      text: string;
      fromBotId: BotId;
      attachments?: Attachment[];
      reply?: boolean;
    },
    onError: (error: unknown) => void,
  ): void {
    try {
      void Promise.resolve(this.options.deliver(input)).catch(onError);
    } catch (error) {
      onError(error);
    }
  }

  private persist(): void {
    try {
      this.store.save(this.asks);
    } catch {
      // The in-memory ask still works; only restart recovery loses this row.
    }
  }
}

export function createAskBotRuntime(options: AskBotRuntimeOptions): AskBotRuntime {
  return new AskBotRuntime(options);
}
