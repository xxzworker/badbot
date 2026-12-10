import { randomUUID } from "node:crypto";
import { isAbortError, roomTurnFor } from "@pibot/core";
import type { Attachment, BotId, ChatMessage } from "@pibot/protocol";
import type { BotRuntimeLike, PromptImage } from "./contracts.js";
import { userErrorText } from "./broadcast.js";
import { describeError, HttpError, stringField } from "./errors.js";
import type { ChatDependencies, HandlerResult, PendingInbound } from "./chat.js";
import type { ChatMediaHandlers } from "./chat-media.js";
import { rebuildBotSession } from "./event-subscription.js";

export interface ChatDeliverHandlers {
  handleChatSend(request: Record<string, unknown>): Promise<HandlerResult>;
  deliverUserMessage(input: {
    botId: string;
    text: string;
    clientId?: string;
    channelMessageId?: string;
    attachments?: Attachment[];
    origin?: NonNullable<ChatMessage["origin"]>;
    /** Second delivery after a session rebuild dropped the first; not resent again. */
    resent?: boolean;
  }): Promise<HandlerResult>;
  deliverBotMessage(input: { botId: BotId; text: string; fromBotId: BotId; attachments?: Attachment[] }): Promise<void>;
  noticeBot(botId: BotId, text: string): Promise<void>;
  rememberPendingInbound(botId: string, input: PendingInbound): PendingInbound;
  removePendingInbound(botId: string, input: PendingInbound): void;
}

/** A queued message a session rebuild dropped twice: say so instead of trying forever. */
export const LOST_TO_REBUILD_NOTICE = "会话刚重启，有一条排队的消息没送到，请再发一次。";

/** Keep a single owner message from monopolizing the JSONL transcript or model context. */
export const MAX_CHAT_MESSAGE_CHARS = 100_000;

export function createChatDeliver(
  deps: ChatDependencies,
  media: ChatMediaHandlers,
  stopAskPeers: (botId: string, peers: readonly string[]) => void,
): ChatDeliverHandlers {
  function rememberPendingInbound(botId: string, input: PendingInbound): PendingInbound {
    deps.queueOf(deps.pendingInbound, botId).push(input);
    return input;
  }
  function removePendingInbound(botId: string, input: PendingInbound): void {
    deps.takeFirst(deps.pendingInbound, botId, (candidate) => candidate === input);
  }
  /** Busy-time messages pi has accepted into a session's queue, and how to send them again. */
  const queuedIn = new WeakMap<PendingInbound, { session: BotRuntimeLike["session"]; resend: () => Promise<void> }>();
  function runPrompt(
    bot: BotRuntimeLike,
    text: string,
    images: PromptImage[] | undefined,
    inboxId: string | undefined,
    pending: PendingInbound,
    via: "prompt" | "followUp" | "steer" = "prompt",
    attachments?: Attachment[],
    resent = false,
  ): void {
    // The stored originals ride along so the echoed bubble and history show the same /media URLs.
    // Videos carry no image blocks, yet the session still needs them for the model's media note.
    const correlationId = pending.clientId ?? pending.inboxId;
    const work = via === "followUp"
      ? bot.session.followUp(text, images, attachments, correlationId)
      : via === "steer"
        ? bot.session.steer(text, images, attachments, correlationId)
        : bot.session.prompt(text, {
            ...(images !== undefined ? { images } : {}),
            ...(attachments !== undefined ? { attachments } : {}),
            ...(correlationId !== undefined ? { clientId: correlationId } : {}),
          });
    const resendLost = async (): Promise<void> => {
      removePendingInbound(bot.botId, pending);
      if (inboxId !== undefined) deps.inbox?.setStatus(inboxId, "failed");
      deps.log.warn({ botId: bot.botId, inboxId, resent }, "queued message lost to a session rebuild");
      try {
        if (resent) {
          const fresh = await deps.pool.getOrCreate(bot.botId);
          if (fresh.session.notice !== undefined) await fresh.session.notice(LOST_TO_REBUILD_NOTICE);
          else deps.appendSessionNotice?.({ botId: bot.botId, text: LOST_TO_REBUILD_NOTICE });
          return;
        }
        await deliverUserMessage({
          botId: bot.botId,
          text,
          ...(pending.clientId !== undefined ? { clientId: pending.clientId } : {}),
          ...(attachments !== undefined ? { attachments } : {}),
          ...(pending.origin !== undefined ? { origin: pending.origin } : {}),
          resent: true,
        });
      } catch (error) {
        deps.log.error({ err: describeError(error), botId: bot.botId }, "resending a lost message failed");
      }
    };
    void work.then(async () => {
      if (via === "prompt") return;
      if (!lostToRebuild(bot, inboxId, pending)) {
        // Now in pi's queue behind the running turn; if that turn fails, its rebuild drops the queue.
        queuedIn.set(pending, { session: bot.session, resend: resendLost });
        return;
      }
      // The session was rebuilt (a failed turn, a persona change) while this message waited for
      // its place, and the old session let it go without handing it to the model.
      await resendLost();
    }, async (error: unknown) => {
      // The owner pressing stop aborts the request, and that arrives here as "This operation was
      // aborted". It is not a failure; drawing it as one punishes the person who asked to stop.
      const stopped = isAbortError(error);
      // Stopped while still being merged, before the model saw it: it waits with pi's queue and
      // goes to the session the stopped turn's own rebuild makes. A second rebuild here would race it.
      if (stopped && via !== "prompt" && neverReached(bot.botId, inboxId, pending)) {
        queuedIn.set(pending, { session: bot.session, resend: resendLost });
        return;
      }
      // Detach any job results held for this failed turn before reportFailure awaits or dispose closes it.
      const pendingJobs = bot.session.takePendingJobBatch?.();
      if (!stopped) {
        deps.log.error({ err: describeError(error), botId: bot.botId }, `${via} failed`);
        await reportFailure(bot, error);
      }
      // The turn never produced a reply: keep the inbox row honest so a later
      // restart does not replay a message the owner already saw fail.
      removePendingInbound(bot.botId, pending);
      if (inboxId !== undefined) deps.inbox?.setStatus(inboxId, "failed");
      // A provider stream can leave pi's transport unusable even after it
      // reports idle. Rebuild lazily so the next message starts cleanly.
      void rebuildBotSession(deps.pool, bot.botId, pendingJobs)
        .then(() => takeStranded(bot))
        .catch((restartError: unknown) => {
          deps.log.error({ err: describeError(restartError), botId: bot.botId }, "session rebuild failed");
        });
    });
  }
  /**
   * Messages queued behind a failed or stopped turn went down with its session. They go to the
   * new session once: a stop ends the bot's own work, not what the owner said while it ran.
   */
  function takeStranded(old: BotRuntimeLike): void {
    const queued = new Set(deps.inbox?.listQueued(old.botId).map((row) => row.id) ?? []);
    for (const pending of [...(deps.pendingInbound.get(old.botId) ?? [])]) {
      const handed = queuedIn.get(pending);
      if (handed?.session !== old.session || pending.matched === true) continue;
      if (pending.inboxId === undefined || !queued.has(pending.inboxId)) continue;
      queuedIn.delete(pending);
      void handed.resend();
    }
  }
  /** Still queued and not echoed: the model has not seen it. */
  function neverReached(botId: string, inboxId: string | undefined, pending: PendingInbound): boolean {
    if (pending.matched === true || inboxId === undefined || deps.inbox === undefined) return false;
    return deps.inbox.listQueued(botId).some((row) => row.id === inboxId);
  }
  /** Never reached the model, and the session it was handed to is gone. */
  function lostToRebuild(bot: BotRuntimeLike, inboxId: string | undefined, pending: PendingInbound): boolean {
    return deps.pool.get(bot.botId)?.session !== bot.session && neverReached(bot.botId, inboxId, pending);
  }
  /**
   * A failed turn leaves its error in the transcript, like any other notice: a tab opened or
   * reloaded later must not find the owner's message with nothing after it.
   */
  async function reportFailure(bot: BotRuntimeLike, error: unknown): Promise<void> {
    if (bot.session.notice !== undefined) {
      try {
        await bot.session.notice(userErrorText(error));
        return;
      } catch (noticeError) {
        deps.log.error({ err: describeError(noticeError), botId: bot.botId }, "failure notice failed");
      }
    }
    deps.appendSessionNotice?.({ botId: bot.botId, text: userErrorText(error) });
    deps.broadcastError(bot.botId, error);
  }
  /**
   * Put a fenced bot message into another bot's own conversation as a queued follow-up.
   * The origin/fromBotId metadata is stamped onto pi's user echo so the UI can name the
   * sender; retain keeps it alive while pi holds the message behind a running turn.
   */
  async function deliverBotMessage(input: {
    botId: BotId;
    text: string;
    fromBotId: BotId;
    attachments?: Attachment[];
  }): Promise<void> {
    if (deps.botConfig(input.botId) === undefined) {
      throw new Error(`未知 bot：${input.botId}`);
    }
    const bot = await deps.pool.getOrCreate(input.botId);
    const pending = rememberPendingInbound(input.botId, {
      text: input.text,
      origin: "bot",
      fromBotId: input.fromBotId,
      retain: true,
    });
    try {
      await bot.session.followUp(
        input.text,
        media.imagesFor(input.botId, input.attachments),
        input.attachments,
      );
    } catch (error) {
      removePendingInbound(input.botId, pending);
      throw error;
    }
  }
  /** Visible system row that does not start a turn (used for ask acknowledgements/failures). */
  async function noticeBot(botId: BotId, text: string): Promise<void> {
    if (deps.botConfig(botId) === undefined) return;
    const runtime = deps.pool.get(botId);
    if (runtime?.session.notice !== undefined) {
      await runtime.session.notice(text);
      return;
    }
    deps.appendSessionNotice?.({ botId, text });
  }
  function emitQueuedUser(
    botId: string,
    text: string,
    clientId: string | undefined,
    attachments: Attachment[] | undefined,
    origin: NonNullable<ChatMessage["origin"]> | undefined,
    inboxId: string | undefined,
  ): PendingInbound {
    // The inbox row id doubles as the bubble id so a refreshed tab restores the
    // same message and message.delivery still finds it.
    const correlationId = clientId ?? inboxId;
    const message: ChatMessage = {
      id: inboxId ?? randomUUID(),
      botId,
      role: "user",
      text,
      delivery: "queued",
      createdAt: deps.now(),
      ...(correlationId !== undefined ? { clientId: correlationId } : {}),
      ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
      ...(origin !== undefined ? { origin } : {}),
    };
    deps.queueOf(deps.pendingSteers, botId).push({
      messageId: message.id,
      text,
      ...(clientId !== undefined ? { clientId } : {}),
    });
    const pending = rememberPendingInbound(botId, {
      text,
      ...(inboxId !== undefined ? { inboxId } : {}),
      ...(clientId !== undefined ? { clientId } : {}),
      ...(origin !== undefined ? { origin } : {}),
    });
    deps.broadcast({ type: "message.start", message });
    deps.broadcast({ type: "message.end", botId, messageId: message.id, message });
    return pending;
  }
  function recordInbox(input: {
    botId: string;
    text: string;
    attachments: Attachment[] | undefined;
    clientId: string | undefined;
    origin: NonNullable<ChatMessage["origin"]> | undefined;
    status: "queued" | "sending";
  }): string | undefined {
    if (deps.inbox === undefined) return undefined;
    try {
      return deps.inbox.create({
        id: randomUUID(),
        botId: input.botId,
        text: input.text,
        ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
        ...(input.clientId !== undefined ? { clientId: input.clientId } : {}),
        ...(input.origin !== undefined ? { origin: input.origin } : {}),
        status: input.status,
      }).id;
    } catch (error) {
      deps.log.error({ err: describeError(error), botId: input.botId }, "inbox write failed");
      throw new Error("消息未能保存，请稍后重试", { cause: error });
    }
  }
  async function handleChatSend(request: Record<string, unknown>): Promise<HandlerResult> {
    const botId = stringField(request, "botId");
    const text = stringField(request, "text");
    if (botId === undefined || text === undefined) {
      return { ok: false, code: "bad_request", message: "chat.send 需要 botId 与 text" };
    }
    if (text.length > MAX_CHAT_MESSAGE_CHARS) {
      return { ok: false, code: "payload_too_large", message: `消息不能超过 ${String(MAX_CHAT_MESSAGE_CHARS)} 个字符` };
    }
    const clientId = stringField(request, "clientId");
    const attachments = media.parseAttachments(request["attachments"]);
    // The composer sends "" for an image-only message, so an empty text is fine as long as
    // something is attached; with neither there is nothing to say and no turn to start.
    if (text.trim() === "" && (attachments === undefined || attachments.length === 0)) {
      return { ok: false, code: "bad_request", message: "消息不能为空" };
    }
    return deliverUserMessage({
      botId,
      text,
      ...(clientId !== undefined ? { clientId } : {}),
      ...(attachments !== undefined ? { attachments } : {}),
    });
  }
  async function deliverUserMessage(input: {
    botId: string;
    text: string;
    clientId?: string;
    channelMessageId?: string;
    attachments?: Attachment[];
    origin?: NonNullable<ChatMessage["origin"]>;
    resent?: boolean;
  }): Promise<HandlerResult> {
    const { botId, text, attachments, origin } = input;
    const clientId = input.clientId ?? input.channelMessageId;
    const resent = input.resent === true;
    if (deps.botConfig(botId) === undefined) {
      return { ok: false, code: "not_found", message: `未知 bot：${botId}` };
    }
    const notReady = deps.chatReady?.(botId);
    if (notReady !== undefined) {
      return { ok: false, code: "provider_not_ready", message: notReady };
    }

    const hasImages = attachments !== undefined && attachments.some((item) => item.kind === "image");
    if (hasImages && !media.modelSupportsImages(botId)) {
      return { ok: false, code: "validation", message: "当前模型不支持图片输入" };
    }

    let images: PromptImage[] | undefined;
    try {
      images = media.imagesFor(botId, attachments);
    } catch (error) {
      if (error instanceof HttpError) {
        return { ok: false, code: error.code, message: error.message };
      }
      throw error;
    }

    const bot = await deps.pool.getOrCreate(botId);
    const inbound =
      hasImages === true ? { kind: "user" as const, hasImages: true } : { kind: "user" as const };
    const decision = deps.decideInbound(inbound, bot.busyState(), deps.modeFor(botId));
    // A group turn owns the shared session: interrupting it from the private chat would stop a
    // reply the room is waiting for. The owner's line queues like "queue" mode and gets its own
    // turn once the group is done.
    const action =
      decision.action === "abort_then_prompt" && roomTurnFor(botId) !== undefined
        ? "follow_up"
        : decision.action;
    let channelInboxId: string | undefined;
    if (input.channelMessageId !== undefined) {
      try {
        if (deps.inbox?.claimChannelMessage === undefined) throw new Error("durable channel inbox unavailable");
        const row = deps.inbox.claimChannelMessage({
          id: randomUUID(), botId, text, status: "queued",
          channelMessageId: input.channelMessageId,
          clientId: clientId ?? input.channelMessageId,
          ...(origin !== undefined ? { origin } : {}),
          ...(attachments !== undefined ? { attachments } : {}),
        });
        if (row === undefined) return { ok: true, result: { type: "ack" } };
        channelInboxId = row.id;
      } catch (error) {
        deps.log.error({ err: describeError(error), botId }, "channel inbox write failed");
        return { ok: false, code: "internal", message: "消息暂时无法保存，请稍后重试" };
      }
    }
    deps.log.info(
      { botId, action, reason: action === decision.action ? decision.reason : "interrupt-demoted-group-turn" },
      "chat.send",
    );
    // An owner who types instead of answering has moved on. An approval expires and its command
    // never runs (a card has no timer, so this is what unblocks the turn), also one a background
    // task raised while the chat was idle. An open question is void: this message is the owner's
    // reply. A secret card stays: it waits for the key whatever else is said. Only the cards of
    // this chat: a card the group is waiting on keeps waiting for its own answer.
    deps.approvalGate?.skipPending?.(botId, "private");
    deps.askUserGate?.skipPending?.(botId, "private");

    // Written before the message is handed to pi. "sending" is the narrow
    // pre-transcript marker; "queued" waits behind the current turn.
    const record = (status: "queued" | "sending"): string | undefined => {
      if (channelInboxId === undefined) return recordInbox({ botId, text, attachments, clientId, origin, status });
      deps.inbox?.setStatus(channelInboxId, status);
      return channelInboxId;
    };
    switch (action) {
      case "prompt": {
        const inboxId = record("sending");
        const pending = rememberPendingInbound(botId, {
          text,
          ...(inboxId !== undefined ? { inboxId } : {}),
          ...(clientId !== undefined ? { clientId } : {}),
          ...(origin !== undefined ? { origin } : {}),
        });
        runPrompt(bot, text, images, inboxId, pending, "prompt", attachments);
        break;
      }
      case "steer": {
        // Not awaited either: a steer that meets a group turn on the shared session waits for it
        // and then runs as its own turn, so the ack must not hang on it.
        const inboxId = record("queued");
        const pending = emitQueuedUser(botId, text, clientId, attachments, origin, inboxId);
        runPrompt(bot, text, images, inboxId, pending, "steer", attachments, resent);
        break;
      }
      case "follow_up": {
        // Not awaited: followUp waits out a compaction (tens of seconds) and, on an idle
        // bot, the whole reply. The ack only means "queued"; the row stays queued until
        // pi takes it, and a real failure still marks it failed (runPrompt's catch).
        const inboxId = record("queued");
        const pending = emitQueuedUser(botId, text, clientId, attachments, origin, inboxId);
        runPrompt(bot, text, images, inboxId, pending, "followUp", attachments, resent);
        break;
      }
      case "abort_then_prompt": {
        // Abort first: the abort's own "idle" must not close the new row.
        // Same cascade as chat.abort: outstanding priority asks to other bots go with the turn.
        const peers = deps.abortAsks?.(botId) ?? [];
        await bot.session.abort();
        stopAskPeers(botId, peers);
        const inboxId = record("sending");
        const pending = rememberPendingInbound(botId, {
          text,
          ...(inboxId !== undefined ? { inboxId } : {}),
          ...(clientId !== undefined ? { clientId } : {}),
          ...(origin !== undefined ? { origin } : {}),
        });
        runPrompt(bot, text, images, inboxId, pending, "prompt", attachments);
        break;
      }
      case "defer": {
        const inboxId = record("queued");
        const pending = rememberPendingInbound(botId, {
          text,
          ...(inboxId !== undefined ? { inboxId } : {}),
          ...(clientId !== undefined ? { clientId } : {}),
          ...(origin !== undefined ? { origin } : {}),
        });
        runPrompt(bot, text, images, inboxId, pending, "followUp", attachments);
        break;
      }
    }

    return { ok: true, result: { type: "ack" } };
  }
  return {
    handleChatSend,
    deliverUserMessage,
    deliverBotMessage,
    noticeBot,
    rememberPendingInbound,
    removePendingInbound,
  };
}
