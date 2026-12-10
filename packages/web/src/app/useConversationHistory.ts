import { useCallback, useEffect, useRef, type Dispatch, type MutableRefObject } from "react";
import { BROWSER_SCREEN_PATH, type BotId, type BrowserScreenView } from "@pibot/protocol";
import type { ChatAction, ChatState, ConversationKey } from "../types.js";
import type { WsClient } from "../connection/wsClient.js";
import type { ToastApi } from "../ui/index.js";
import { canLoadEarlier, earlierHistoryBefore } from "../state/chatReducer.js";
import { api } from "../api/index.js";
import { botViewsFromHttp, roomViewsFromHttp } from "../utils/listBootstrap.js";
import { schedulePrefetchBatch, selectPrefetchKeys } from "../utils/prefetchPolicy.js";
import { readServerVersion, shouldPromptServerReload } from "../utils/serverVersion.js";
import { isPageLayout } from "../hooks/usePageLayout.js";

/** Delay before falling back to HTTP when the early WebSocket has not answered yet. */
const HTTP_FALLBACK_DELAY_MS = 700;

interface UseConversationHistoryParams {
  state: ChatState;
  dispatch: Dispatch<ChatAction>;
  stateRef: MutableRefObject<ChatState>;
  clientRef: MutableRefObject<WsClient | null>;
  scenarioName: string | null | undefined;
  liveSyncedRef: MutableRefObject<boolean>;
  createdBots: MutableRefObject<string[]>;
  loadedServerVersion: MutableRefObject<string | undefined>;
  promptedServerVersion: MutableRefObject<string | undefined>;
  toast: ToastApi;
  readLastBot: () => BotId | null;
}

export function useConversationHistory({
  state,
  dispatch,
  stateRef,
  clientRef,
  scenarioName,
  liveSyncedRef,
  createdBots,
  loadedServerVersion,
  promptedServerVersion,
  toast,
  readLastBot,
}: UseConversationHistoryParams) {
  // First page of a bot or room, one request per conversation at a time: the effects below re-run on
  // every conversation update, and a sidebar hover may already have asked.
  const historyInFlight = useRef(new Set<ConversationKey>());
  const historyRetry = useRef(new Set<ConversationKey>());
  const loadHistory = useCallback((key: ConversationKey, force = false) => {
    const client = clientRef.current;
    if (!client || client.getStatus() !== "connected") return;
    if (historyInFlight.current.has(key)) return;
    if (!force && stateRef.current.conversations[key]?.historyLoaded) return;

    const isRoom = key.startsWith("room:");
    const id = key.slice(isRoom ? 5 : 4);
    historyInFlight.current.add(key);
    const request = isRoom
      ? client.request({ type: "room.history", roomId: id })
      : client.request({ type: "chat.history", botId: id });
    request
      .then((res) => {
        historyRetry.current.delete(key);
        if (res.type === "room.history") {
          dispatch({
            type: "local.setRoomHistory",
            roomId: id,
            messages: res.messages,
            tools: res.tools,
            hasMore: res.hasMore,
            ...(res.cards !== undefined ? { cards: res.cards } : {}),
          });
        } else if (res.type === "chat.history") {
          dispatch({
            type: "local.setHistory",
            botId: id,
            messages: res.messages,
            tools: res.tools,
            hasMore: res.hasMore,
            ...(res.plan !== undefined ? { plan: res.plan } : {}),
            ...(res.pending !== undefined ? { pending: res.pending } : {}),
            ...(res.cards !== undefined ? { cards: res.cards } : {}),
          });
        }
      })
      .catch((err) => {
        console.error(`Failed to load history for ${key}:`, err);
        // A phone radio often drops the first frame after the socket opens. One retry; a persistent
        // failure stays on the skeleton rather than looping the request.
        if (historyRetry.current.has(key)) return;
        historyRetry.current.add(key);
        window.setTimeout(() => {
          if (clientRef.current?.getStatus() !== "connected") return;
          if (stateRef.current.conversations[key]?.historyLoaded) return;
          loadHistory(key);
        }, 800);
      })
      .finally(() => {
        historyInFlight.current.delete(key);
      });
  }, []);

  // Safari can leave the socket in CONNECTING (no banner: that status is silent) so the list never
  // leaves the skeleton. Wait briefly for the early socket first so fast loads avoid duplicate HTTP
  // requests, then seed from HTTP if the socket still has not answered.
  useEffect(() => {
    if (scenarioName) return;
    let cancelled = false;
    const pullHttp = (): void => {
      if (liveSyncedRef.current || stateRef.current.connection === "connected") return;
      const creationIndex = createdBots.current.length;
      void Promise.allSettled([api.getBots(), api.getRooms()]).then((results) => {
        if (cancelled || liveSyncedRef.current) return;
        const botsResult = results[0];
        const roomsResult = results[1];
        if (botsResult.status === "fulfilled") {
          liveSyncedRef.current = true;
          dispatch({ type: "local.setBots", bots: botViewsFromHttp(botsResult.value.bots), preserveIds: createdBots.current.slice(creationIndex) });
        } else {
          console.error("Failed to load bots:", botsResult.reason);
        }
        if (roomsResult.status === "fulfilled") {
          dispatch({ type: "local.setRooms", rooms: roomViewsFromHttp(roomsResult.value.rooms) });
        } else {
          console.error("Failed to load rooms:", roomsResult.reason);
        }
      });
    };
    const fallbackTimer = window.setTimeout(pullHttp, HTTP_FALLBACK_DELAY_MS);
    const onVisible = (): void => {
      if (document.visibilityState === "visible") pullHttp();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", pullHttp);
    return () => {
      cancelled = true;
      window.clearTimeout(fallbackTimer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", pullHttp);
    };
  }, [scenarioName]);

  // When connection turns "connected", re-fetch bots.list and rooms.list
  useEffect(() => {
    if (scenarioName || state.connection !== "connected" || !clientRef.current) return;

    // A deploy leaves this tab on its old bundle; the reconnect is the first moment it can notice.
    void readServerVersion().then((running) => {
      if (running === undefined) return;
      loadedServerVersion.current ??= running;
      if (!shouldPromptServerReload(loadedServerVersion.current, running)) return;
      if (promptedServerVersion.current === running) return;
      promptedServerVersion.current = running;
      toast.info("服务端已更新，点击刷新", {
        durationMs: 30000,
        onClick: () => window.location.reload(),
      });
    });

    historyRetry.current.clear();
    const client = clientRef.current;
    let botsRetry: number | undefined;
    let botsTries = 0;
    const pullBots = (): void => {
      const creationIndex = createdBots.current.length;
      client
        .request({ type: "bots.list" })
        .then((res) => {
          if (res.type === "bots.list") {
            liveSyncedRef.current = true;
            dispatch({ type: "local.setBots", bots: res.bots, preserveIds: createdBots.current.slice(creationIndex) });
          }
        })
        .catch((err) => {
          console.error("Failed to load bots:", err);
          botsTries += 1;
          if (botsTries >= 4 || liveSyncedRef.current) return;
          botsRetry = window.setTimeout(() => {
            botsRetry = undefined;
            if (clientRef.current === client && client.getStatus() === "connected" && !liveSyncedRef.current) {
              pullBots();
            }
          }, 800);
        });
    };
    pullBots();

    clientRef.current
      .request({ type: "rooms.list" })
      .then((res) => {
        if (res.type === "rooms.list") {
          dispatch({ type: "local.setRooms", rooms: res.rooms });
        }
      })
      .catch((err) => {
        console.error("Failed to load rooms:", err);
      });

    clientRef.current
      .request({ type: "chat.previews" })
      .then((res) => {
        if (res.type === "chat.previews") {
          dispatch({ type: "local.setPreviews", previews: res.previews });
        }
      })
      .catch((err) => {
        console.error("Failed to load previews:", err);
      });

    // At "/" the bot to open is only known once bots.list answers; ask for the likely one now.
    const last = readLastBot();
    if (window.location.pathname === "/" && last !== null) loadHistory(`bot:${last}`);

    // Socket was down: live events were missed. Reload every conversation already on screen.
    for (const key of Object.keys(stateRef.current.conversations) as ConversationKey[]) {
      if (stateRef.current.conversations[key]?.historyLoaded === true) loadHistory(key, true);
    }
    return () => {
      if (botsRetry !== undefined) window.clearTimeout(botsRetry);
    };
  }, [state.connection, scenarioName, loadHistory, toast]);

  // When activeBotId changes, fetch history if not yet loaded
  useEffect(() => {
    if (state.activeBotId && state.connection === "connected") loadHistory(`bot:${state.activeBotId}`);
  }, [state.activeBotId, state.connection, state.conversations, loadHistory]);

  // Like Telegram, recent chats open at once: when the browser is idle after connecting,
  // prefetch the first page of top recent conversations in small batches (throttled on mobile/slow
  // networks). Remaining conversations prefetch on hover/touch via onPrefetch.
  const conversationIds = [
    ...state.bots.map((bot) => `bot:${bot.id}`),
    ...state.rooms.map((room) => `room:${room.id}`),
  ].join(" ");
  useEffect(() => {
    if (scenarioName || state.connection !== "connected" || conversationIds === "") return;
    let cancelBatch: (() => void) | undefined;
    const run = (): void => {
      const current = stateRef.current;
      const loadedKeys: Record<string, boolean> = {};
      for (const [k, conv] of Object.entries(current.conversations)) {
        if (conv.historyLoaded) loadedKeys[k] = true;
      }
      const keys = selectPrefetchKeys({
        bots: current.bots,
        rooms: current.rooms,
        previews: current.previews,
        loadedKeys,
        pageLayout: isPageLayout(),
      });
      cancelBatch = schedulePrefetchBatch(keys, (key) => loadHistory(key));
    };
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(run, { timeout: 2000 });
      return () => {
        window.cancelIdleCallback(id);
        cancelBatch?.();
      };
    }
    const id = window.setTimeout(run, 500);
    return () => {
      window.clearTimeout(id);
      cancelBatch?.();
    };
  }, [conversationIds, state.connection, scenarioName, loadHistory]);

  // The chat header shows how many reminders are pending for the active bot. This needs its
  // own effect: folded into the history effect above, every conversation update re-ran it,
  // its own dispatch produced another update, and the request repeated as fast as the
  // network answered until the browser ran out of connections.
  useEffect(() => {
    const botId = state.activeBotId;
    // Asked once per connection: a reconnect may have missed wakeup changes, "connecting" adds nothing.
    if (scenarioName || !botId || state.connection !== "connected") return;
    api
      .getWakeups(botId)
      .then((res) => {
        dispatch({
          type: "local.setWakeups",
          botId,
          wakeups: res.wakeups,
        });
      })
      .catch(() => {});
  }, [state.activeBotId, state.connection, scenarioName]);

  // A browser helper that started before this page (or before a reconnect) only shows once asked for.
  useEffect(() => {
    if (scenarioName || state.connection !== "connected") return;
    api
      .request<BrowserScreenView>(BROWSER_SCREEN_PATH)
      .then((view) => {
        if (view.activity !== undefined) dispatch({ type: "subagent.activity", ...view.activity });
      })
      .catch(() => {});
  }, [state.connection, scenarioName]);

  // Jobs only arrive live as job.update; after a refresh the bar is empty until we ask.
  useEffect(() => {
    const botId = state.activeBotId;
    if (scenarioName || !botId || state.connection !== "connected") return;
    api
      .getJobs(botId)
      .then((res) => {
        dispatch({ type: "local.setJobs", botId, jobs: res.jobs });
      })
      .catch(() => {});
  }, [state.activeBotId, state.connection, scenarioName]);

  // The chat list shows a bot waiting on a background job as at work (presenceWithJobs), so it needs
  // those jobs too. The phone's list page has no open bot, so fetch them for every bot the server
  // says has one running — and for any bot still holding a running job locally, because a job that
  // ended while the phone was offline never sends job.update and would keep its card at work.
  const botsWithJobs = (() => {
    const ids = new Set<BotId>(state.bots.filter((bot) => bot.activeJobs > 0).map((bot) => bot.id));
    for (const [botId, jobs] of Object.entries(state.jobs)) {
      if (Object.values(jobs).some((job) => job.status === "running")) ids.add(botId as BotId);
    }
    return [...ids].sort().join(" ");
  })();
  useEffect(() => {
    if (scenarioName || state.connection !== "connected" || botsWithJobs === "") return;
    for (const botId of botsWithJobs.split(" ") as BotId[]) {
      api
        .getJobs(botId)
        .then((res) => dispatch({ type: "local.setJobs", botId, jobs: res.jobs }))
        .catch(() => {});
    }
  }, [botsWithJobs, state.connection, scenarioName]);

  // Older history for the open bot or room: one path for both, one request per conversation at a time.
  const earlierInFlight = useRef(new Set<string>());
  const loadEarlierHistory = useCallback((key: ConversationKey) => {
    const client = clientRef.current;
    const conv = stateRef.current.conversations[key];
    if (!client || earlierInFlight.current.has(key) || !canLoadEarlier(conv)) return;
    const before = earlierHistoryBefore(conv?.messages ?? []);
    if (before === null) return;

    const isRoom = key.startsWith("room:");
    const id = key.slice(isRoom ? 5 : 4);
    earlierInFlight.current.add(key);
    dispatch({ type: "local.earlierHistoryStart", key });
    const request = isRoom
      ? client.request({ type: "room.history", roomId: id, before })
      : client.request({ type: "chat.history", botId: id, before });
    request
      .then((res) => {
        // The reader left this conversation before the page came back: drop it, it is fetched again on return.
        const current = stateRef.current;
        const open = isRoom ? current.activeRoomId === id : current.activeBotId === id;
        if (!open) return;
        if (res.type === "room.history") {
          dispatch({
            type: "local.mergeRoomHistory",
            roomId: id,
            messages: res.messages,
            tools: res.tools,
            hasMore: res.hasMore,
          });
        } else if (res.type === "chat.history") {
          dispatch({
            type: "local.mergeHistory",
            botId: id,
            messages: res.messages,
            tools: res.tools,
            hasMore: res.hasMore,
          });
        }
      })
      .catch((err) => {
        console.error(`Failed to load earlier history for ${key}:`, err);
      })
      .finally(() => {
        earlierInFlight.current.delete(key);
        dispatch({ type: "local.earlierHistoryEnd", key });
      });
  }, []);

  // When activeRoomId changes, fetch room history if not yet loaded
  useEffect(() => {
    if (state.activeRoomId && state.connection === "connected") loadHistory(`room:${state.activeRoomId}`);
  }, [state.activeRoomId, state.connection, state.conversations, loadHistory]);

  return { loadHistory, loadEarlierHistory };
}
