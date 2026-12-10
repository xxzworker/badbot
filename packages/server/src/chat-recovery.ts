import type { ChatMessage, HistoryCursor } from "@pibot/protocol";
import type { BotRuntimeLike, InboxMessageLike, PromptImage } from "./contracts.js";
import { describeError } from "./errors.js";
import { INBOX_INTERRUPTED_NOTICE, type ChatDependencies, type PendingInbound } from "./chat.js";
import type { ChatMediaHandlers } from "./chat-media.js";

export function createChatRecovery(
  deps: ChatDependencies,
  media: ChatMediaHandlers,
  rememberPendingInbound: (botId: string, input: PendingInbound) => PendingInbound,
  removePendingInbound: (botId: string, input: PendingInbound) => void,
): () => Promise<void> {
  async function recoverInbox(): Promise<void> {
    const interrupted = deps.inbox?.interruptRunning() ?? [];
    for (const botId of interrupted) {
      try {
        deps.appendSessionNotice?.({ botId, text: INBOX_INTERRUPTED_NOTICE });
      } catch (error) {
        deps.log.error({ err: describeError(error), botId }, "restart notice failed");
      }
    }

    const botIds = new Set<string>();
    for (const botId of deps.inbox?.botsWithStatus("queued") ?? []) botIds.add(botId);
    for (const botId of deps.inbox?.botsWithStatus("sending") ?? []) botIds.add(botId);

    // Bots replay side by side: one waiting on its owner (an approval card) must not hold up the rest.
    await Promise.all([...botIds].map(async (botId) => {
      const queuedRows =
        deps.inbox?.listByStatus?.(botId, "queued") ??
        deps.inbox?.listQueued(botId) ??
        [];
      const sendingRows = deps.inbox?.listByStatus?.(botId, "sending") ?? [];
      const rows =
        deps.inbox?.listByBot?.(botId).filter((row) => row.status === "sending" || row.status === "queued") ??
        [...sendingRows, ...queuedRows];
      if (rows.length === 0) return;
      let bot: BotRuntimeLike;
      try {
        bot = await deps.pool.getOrCreate(botId);
      } catch (error) {
        deps.log.error({ err: describeError(error), botId }, "inbox recovery: session unavailable");
        return;
      }
      const replayRows = rowsToReplay(botId, rows);
      for (const [index, row] of replayRows.entries()) {
        await replayInboxRow(bot, row, index === 0);
      }
    }));
  }

  /**
   * The rows still owed a reply, minus the ones the transcript already holds.
   *
   * A client that retried a send writes two rows with one clientId; replaying both
   * would double the message. A row whose own delivery cannot be checked (the
   * transcript is unreadable) stays pending instead of being replayed blind: a
   * duplicate is worse than a message that waits for the next start.
   */
  function rowsToReplay(botId: string, rows: readonly InboxMessageLike[]): InboxMessageLike[] {
    const settledClientIds = new Set<string>();
    for (const row of deps.inbox?.listByBot?.(botId) ?? []) {
      if (row.status === "done" && row.clientId !== null) settledClientIds.add(row.clientId);
    }
    const deliveredIds = rows.some((row) => row.status === "sending") ? transcriptClientIds(botId) : new Set<string>();
    const replayRows: InboxMessageLike[] = [];
    const queuedClientIds = new Set<string>();
    for (const row of rows) {
      const clientId = row.clientId;
      if (clientId !== null && (settledClientIds.has(clientId) || queuedClientIds.has(clientId))) {
        deps.inbox?.setStatus(row.id, "done");
        deps.log.info({ botId, inboxId: row.id, clientId }, "deduplicated inbox replay");
        continue;
      }
      if (row.status === "sending") {
        if (deliveredIds === undefined) continue;
        if (deliveredIds.has(row.clientId ?? row.id)) {
          deps.inbox?.setStatus(row.id, "done");
          deps.log.info({ botId, inboxId: row.id }, "deduplicated inbox replay");
          continue;
        }
      }
      replayRows.push(row);
      if (clientId !== null) queuedClientIds.add(clientId);
    }
    return replayRows;
  }

  /** Scan by entry cursor; neither repeated text nor a fixed latest-page horizon proves delivery. */
  function transcriptClientIds(botId: string): Set<string> | undefined {
    const ids = new Set<string>();
    let before: HistoryCursor | undefined;
    try {
      for (;;) {
        const history = deps.readHistory({ botId, dataDir: deps.dataDir, limit: 200, ...(before !== undefined ? { before } : {}) });
        if (history.corrupted === true) {
          deps.log.warn({ botId }, "inbox dedupe check failed");
          return undefined;
        }
        for (const message of history.messages) {
          if (message.role !== "user") continue;
          if (message.clientId !== undefined) ids.add(message.clientId);
          for (const id of message.clientIds ?? []) ids.add(id);
        }
        if (!history.hasMore) return ids;
        const oldest = history.messages[0];
        if (oldest === undefined || oldest.id === before?.id) return undefined;
        before = { createdAt: oldest.createdAt, id: oldest.id };
      }
    } catch (error) {
      deps.log.warn({ botId, err: describeError(error) }, "inbox dedupe check failed");
      return undefined;
    }
  }

  /** Replays one queued row in arrival order, keeping a restart from starting two turns at once. */
  async function replayInboxRow(bot: BotRuntimeLike, row: InboxMessageLike, first: boolean): Promise<void> {
    let images: PromptImage[] | undefined;
    try {
      images = media.imagesFor(bot.botId, row.attachments ?? undefined);
    } catch (error) {
      deps.log.error(
        { err: describeError(error), botId: bot.botId, inboxId: row.id },
        "inbox replay: attachment unavailable",
      );
      deps.inbox?.setStatus(row.id, "failed");
      return;
    }
    deps.inbox?.setStatus(row.id, "sending");
    const pending = rememberPendingInbound(bot.botId, {
      inboxId: row.id,
      text: row.text,
      ...(row.clientId !== null ? { clientId: row.clientId } : {}),
      ...(row.origin !== null ? { origin: row.origin as NonNullable<ChatMessage["origin"]> } : {}),
    });
    try {
      const attachments = row.attachments ?? undefined;
      const clientId = row.clientId ?? row.id;
      if (first) {
        await bot.session.prompt(row.text, {
          ...(images !== undefined ? { images } : {}),
          ...(attachments !== undefined ? { attachments } : {}),
          clientId,
        });
      } else {
        await bot.session.followUp(row.text, images, attachments, clientId);
      }
    } catch (error) {
      removePendingInbound(bot.botId, pending);
      deps.log.error(
        { err: describeError(error), botId: bot.botId, inboxId: row.id },
        "inbox replay failed",
      );
    }
  }

  return recoverInbox;
}
