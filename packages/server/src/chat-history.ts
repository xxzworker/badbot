import { isAbortError } from "@pibot/core";
import { historyBefore } from "./history-cursor.js";
import type { ChatMessage, ChatPreview } from "@pibot/protocol";
import { describeError, HttpError, numberField, stringField } from "./errors.js";
import type { ChatDependencies, HandlerResult } from "./chat.js";
import { openCards, withCardState } from "./card-history.js";

export interface ChatHistoryHandlers {
  handleChatAbort(request: Record<string, unknown>): Promise<HandlerResult>;
  handleChatHistory(request: Record<string, unknown>): HandlerResult;
  handleChatPreviews(): HandlerResult;
  handleChatCompact(request: Record<string, unknown>): Promise<HandlerResult>;
  handleChatReset(request: Record<string, unknown>): Promise<HandlerResult>;
}

/** Shown in place of a transcript the server cannot read at all. */
export const CORRUPTED_HISTORY_NOTICE = "这段聊天记录损坏，已跳过无法读取的部分";

/** One hop: bots this one had open priority asks with stop their turn too. */
export function stopAskPeers(deps: ChatDependencies, botId: string, peers: readonly string[]): void {
  for (const peer of peers) {
    if (peer === botId) continue;
    deps.abortAsks?.(peer);
    deps.approvalGate?.skipPending?.(peer);
    const peerBot = deps.pool.get(peer);
    if (peerBot !== undefined) {
      void peerBot.session.abort().catch((error: unknown) => {
        deps.log.error({ err: describeError(error), botId: peer }, "abort failed");
      });
    }
  }
}

export function stopTurn(deps: ChatDependencies, botId: string): void {
  const peers = deps.abortAsks?.(botId) ?? [];
  // A turn blocked on an approval cannot stop until the card settles, and a late "allow"
  // must not run a command from a stopped turn. Question and secret cards ended their turn
  // already; a stop leaves them for the owner.
  deps.approvalGate?.skipPending?.(botId);
  const bot = deps.pool.get(botId);
  if (bot !== undefined) {
    void bot.session.abort().catch((error: unknown) => {
      deps.log.error({ err: describeError(error), botId }, "abort failed");
    });
  }
  stopAskPeers(deps, botId, peers);
}

export function createChatHistory(
  deps: ChatDependencies,
  stopTurn: (botId: string) => void,
): ChatHistoryHandlers {
  async function handleChatAbort(request: Record<string, unknown>): Promise<HandlerResult> {
    const botId = stringField(request, "botId");
    if (botId === undefined) {
      return { ok: false, code: "bad_request", message: "chat.abort 需要 botId" };
    }
    if (deps.botConfig(botId) === undefined) {
      return { ok: false, code: "not_found", message: `未知 bot：${botId}` };
    }
    stopTurn(botId);
    return { ok: true, result: { type: "ack" } };
  }

  /** Inbox rows the transcript does not contain yet, as queued chat bubbles. */
  function pendingChatMessages(botId: string): ChatMessage[] {
    return (deps.inbox?.listQueued(botId) ?? []).map((row) => ({
      id: row.id,
      botId: row.botId,
      role: "user" as const,
      text: row.text,
      delivery: "queued" as const,
      createdAt: row.createdAt,
      clientId: row.clientId ?? row.id,
      ...(row.attachments !== null && row.attachments.length > 0 ? { attachments: row.attachments } : {}),
      ...(row.origin !== null ? { origin: row.origin as NonNullable<ChatMessage["origin"]> } : {}),
    }));
  }

  function handleChatHistory(request: Record<string, unknown>): HandlerResult {
    const botId = stringField(request, "botId");
    if (botId === undefined) {
      return { ok: false, code: "bad_request", message: "chat.history 需要 botId" };
    }
    if (deps.botConfig(botId) === undefined) {
      return { ok: false, code: "not_found", message: `未知 bot：${botId}` };
    }
    const before = historyBefore(request["before"]);
    const limit = numberField(request, "limit");
    const turnLive = deps.pool.get(botId)?.busyState().running === true;
    let page: ReturnType<typeof deps.readHistory>;
    try {
      page = deps.readHistory({
        botId,
        dataDir: deps.dataDir,
        ...(before !== undefined ? { before } : {}),
        ...(limit !== undefined ? { limit } : {}),
        turnLive,
      });
    } catch (error) {
      // An unreadable transcript must not close the chat: the owner can still send a
      // message, and the empty page says what happened. The file stays untouched.
      deps.log.error({ err: describeError(error), botId }, "chat.history unreadable");
      page = { messages: [], tools: [], hasMore: false, corrupted: true };
    }
    if (page.corrupted === true) {
      deps.log.warn({ botId }, "chat.history skipped a damaged transcript");
    }
    // A live session owns the plan: one it closed must not come back from the transcript.
    const livePlan = deps.pool.get(botId)?.session.getPlan?.();
    const plan = livePlan === undefined ? page.plan : livePlan.length > 0 ? livePlan : undefined;
    const pending = before === undefined ? pendingChatMessages(botId) : [];
    const messages =
      page.corrupted === true
        ? [
            {
              id: `corrupted-${botId}`,
              botId,
              role: "system" as const,
              text: CORRUPTED_HISTORY_NOTICE,
              createdAt: deps.now(),
            },
          ]
        : deps.reactions === undefined
          ? page.messages
          : deps.reactions.attach(page.messages, { botId });
    // Latest page = the open chat. Build the session now so the first send is not
    // blocked on createAgentSession (skills, tools, model runtime).
    if (before === undefined && deps.pool.get(botId) === undefined) {
      void deps.pool.getOrCreate(botId).catch((error: unknown) => {
        deps.log.error({ err: describeError(error), botId }, "session warmup failed");
      });
    }
    const cards = before === undefined ? openCards(deps, { botId }) : [];
    return {
      ok: true,
      result: {
        type: "chat.history",
        messages,
        tools: withCardState(page.tools, deps),
        hasMore: page.hasMore,
        ...(plan !== undefined ? { plan } : {}),
        ...(pending.length > 0 ? { pending } : {}),
        // Always on the newest page, even empty: the client drops a card settled while it was away.
        ...(before === undefined ? { cards } : {}),
      },
    };
  }

  /** One indexed lookup per chat and room, so the sidebar has text before any history loads. */
  function handleChatPreviews(): HandlerResult {
    const search = deps.store?.search;
    const previews: ChatPreview[] = [];
    if (search !== undefined) {
      for (const config of deps.listBotConfigs()) {
        const preview = search.preview({ botId: config.id });
        if (preview !== undefined) previews.push({ botId: config.id, ...preview });
      }
      for (const room of deps.rooms?.listViews() ?? []) {
        const preview = search.preview({ roomId: room.id });
        if (preview !== undefined) previews.push({ roomId: room.id, ...preview });
      }
    }
    return { ok: true, result: { type: "chat.previews", previews } };
  }

  async function handleChatCompact(request: Record<string, unknown>): Promise<HandlerResult> {
    const botId = stringField(request, "botId");
    if (botId === undefined) {
      return { ok: false, code: "bad_request", message: "chat.compact 需要 botId" };
    }
    if (deps.botConfig(botId) === undefined) {
      return { ok: false, code: "not_found", message: `未知 bot：${botId}` };
    }
    // After a restart the session is not loaded yet; compacting must load it, not silently ack.
    const bot = await deps.pool.getOrCreate(botId);
    if (bot.busyState().compacting) {
      return { ok: false, code: "conflict", message: "正在压缩上下文，请稍候" };
    }
    if (bot.session.compact === undefined) {
      return { ok: true, result: { type: "ack" } };
    }
    try {
      await bot.session.compact();
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
      if (code === "conflict") {
        return { ok: false, code: "conflict", message: "正在压缩上下文，请稍候" };
      }
      if (isAbortError(error)) {
        return { ok: false, code: "aborted", message: "已停止，未压缩上下文" };
      }
      // pi refuses short or just-compacted sessions with plain errors.
      const message = error instanceof Error ? error.message : "";
      if (message.startsWith("Nothing to compact") || message === "Already compacted") {
        return { ok: false, code: "bad_request", message: "对话还很短，暂时不需要压缩" };
      }
      throw error;
    }
    return { ok: true, result: { type: "ack" } };
  }

  async function handleChatReset(request: Record<string, unknown>): Promise<HandlerResult> {
    const botId = stringField(request, "botId");
    if (botId === undefined) {
      return { ok: false, code: "bad_request", message: "chat.reset 需要 botId" };
    }
    if (deps.store === undefined) {
      if (deps.botConfig(botId) === undefined) {
        return { ok: false, code: "not_found", message: `未知 bot：${botId}` };
      }
      const runtime = deps.pool.get(botId);
      if (runtime?.busyState().running === true) {
        return { ok: false, code: "conflict", message: "机器人正在运行，请先停止后再开始新对话" };
      }
      if (runtime !== undefined) await deps.pool.dispose(botId);
      await deps.pool.getOrCreate(botId);
      deps.approvalGate?.forget?.(botId);
      deps.broadcast({ type: "chat.reset", botId });
      return { ok: true, result: { type: "ack" } };
    }
    try {
      await deps.resetConversation(botId);
      deps.approvalGate?.forget?.(botId);
      return { ok: true, result: { type: "ack" } };
    } catch (error) {
      if (error instanceof HttpError) {
        return { ok: false, code: error.code, message: error.message };
      }
      throw error;
    }
  }

  return { handleChatAbort, handleChatHistory, handleChatPreviews, handleChatCompact, handleChatReset };
}
