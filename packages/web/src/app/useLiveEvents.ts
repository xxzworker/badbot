import { useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { BrandingInfo, Profile, ServerEvent } from "@pibot/protocol";
import type { ChatAction, ChatState } from "../types.js";
import type { WsClient } from "../connection/wsClient.js";
import { takeWsClient } from "../connection/earlyClient.js";
import { conversationKey } from "../state/chatReducer.js";
import { shouldNotifyDesktop, shouldNotifyProactive } from "../utils/notifications.js";
import {
  playNotifySound,
  readNotifySound,
  shouldPlayNotifySound,
} from "../utils/notifySound.js";
import type { useNavigate } from "../router/index.js";
import { ROUTES } from "../router/routes.js";
import { sendAndroidNotification } from "../utils/androidBridge.js";

interface UseLiveEventsParams {
  scenarioName: string | null | undefined;
  clientRef: MutableRefObject<WsClient | null>;
  dispatch: Dispatch<ChatAction>;
  setHandoverRevision: Dispatch<SetStateAction<number>>;
  stateRef: MutableRefObject<ChatState>;
  profileRef: MutableRefObject<Profile | null>;
  brandingRef: MutableRefObject<BrandingInfo>;
  navigate: ReturnType<typeof useNavigate>;
}

export function useLiveEvents({
  scenarioName,
  clientRef,
  dispatch,
  setHandoverRevision,
  stateRef,
  profileRef,
  brandingRef,
  navigate,
}: UseLiveEventsParams): void {

  // Initialize WsClient once (unless running seeded scenario)
  useEffect(() => {
    if (scenarioName) return;

    const client = takeWsClient();
    clientRef.current = client;
    const android = typeof window !== "undefined" ? window.pibotAndroid : undefined;

    const unsubStatus = client.onStatusChange((status) => {
      dispatch({ type: "local.setConnectionStatus", status });
      android?.setConnectionConnected?.(status === "connected");
    });

    type Delta = Extract<ServerEvent, { type: "message.delta" }>;
    // Deltas are many per frame on a fast model; the screen needs one update per frame.
    let pending: Delta | null = null;
    let frame: number | null = null;
    const flush = (): void => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      if (pending === null) return;
      const event = pending;
      pending = null;
      dispatch(event);
    };
    let lastSoundAt: number | null = null;
    const desktop = typeof window !== "undefined" ? window.pibotDesktop : undefined;
    const unsubEvent = client.onEvent((event) => {
      if (event.type === "message.delta") {
        if (pending !== null && pending.messageId === event.messageId && pending.thinking === event.thinking) {
          pending = { ...pending, textDelta: pending.textDelta + event.textDelta };
        } else {
          flush();
          pending = event;
        }
        frame ??= requestAnimationFrame(flush);
        return;
      }
      // Anything else lands after the text before it, as it did unbuffered.
      flush();
      // A browser helper starting or finishing changes the screen page's status too.
      const browserRun = event.type === "subagent.activity" && event.role === "browser" && (event.state === "started" || event.state === "finished");
      if (browserRun || event.type === "browser.handover" || event.type === "browser.handover.resolved") {
        setHandoverRevision((revision) => revision + 1);
      }
      if (event.type === "message.end" && event.message.role === "assistant") {
        const current = stateRef.current;
        const now = Date.now();
        if (
          (desktop !== undefined || android !== undefined) &&
          shouldNotifyDesktop({
            message: event.message,
            preferences: profileRef.current?.preferences,
            hidden: document.hidden || !document.hasFocus(),
          })
        ) {
          const botName = current.bots.find((b) => b.id === event.message.botId)?.name || `${brandingRef.current.name} 助手`;
          const roomName = event.message.roomId === undefined ? undefined : current.rooms.find((r) => r.id === event.message.roomId)?.name;
          const title = roomName === undefined ? botName : `${botName}（${roomName}）`;
          const shortText = event.message.text.trim().replace(/\s+/g, " ").slice(0, 120) || "发来一个附件";
          const sendNotification = (): void => {
            try {
              // One notification per chat, like Telegram: a newer reply replaces the older one.
              const roomId = event.message.roomId;
              const conversationPath = roomId === undefined ? ROUTES.chat(event.message.botId) : ROUTES.room(roomId);
              if (android !== undefined) {
                sendAndroidNotification(android, {
                  title,
                  body: shortText,
                  conversationPath,
                  tag: conversationKey(event.message.botId, event.message.roomId),
                });
              } else if (desktop !== undefined && typeof Notification !== "undefined") {
                const notification = new Notification(title, {
                  body: shortText,
                  tag: conversationKey(event.message.botId, event.message.roomId),
                });
                notification.onclick = () => {
                  desktop.show();
                  navigate(conversationPath);
                };
              }
            } catch {
              // Ignore unavailable native notifications.
            }
          };
          if (android !== undefined) {
            if (android.notificationsEnabled()) sendNotification();
          } else if (desktop !== undefined) {
            void desktop.notificationsEnabled().then((enabled) => {
              if (enabled) sendNotification();
            });
          }
        }
        if (
          shouldPlayNotifySound({
            message: event.message,
            key: conversationKey(event.botId, event.roomId),
            enabled: readNotifySound(),
            hidden: typeof document !== "undefined" && document.hidden,
            activeKey:
              current.activeRoomId || current.activeBotId
                ? conversationKey(current.activeBotId, current.activeRoomId)
                : null,
            now,
            lastAt: lastSoundAt,
          })
        ) {
          lastSoundAt = now;
          playNotifySound();
        }
      }

      // Proactive message notification when page is hidden
      if (
        event.type === "message.start" &&
        event.message.role === "assistant" &&
        (event.message.origin === "wakeup" || event.message.origin === "job") &&
        typeof window !== "undefined" &&
        window.pibotDesktop === undefined &&
        window.pibotAndroid === undefined &&
        typeof Notification !== "undefined" &&
        shouldNotifyProactive({
          preferences: profileRef.current?.preferences,
          botId: event.message.botId,
          hidden: typeof document !== "undefined" && document.hidden,
          permission: Notification.permission,
        })
      ) {
        const botName =
          stateRef.current.bots.find((b) => b.id === event.message.botId)?.name || `${brandingRef.current.name} 助手`;
        try {
          new Notification(botName, {
            body: event.message.text || "后台巡检已完成，点开看结果",
            icon: brandingRef.current.logos.svg,
          });
        } catch {
          // Ignore
        }
      }

      dispatch(event);
    });

    client.connect();
    // The desktop app says when the computer wakes: the socket may be dead without knowing it.
    const unsubResume = window.pibotDesktop?.onResume(() => client.verifyConnection());

    return () => {
      flush();
      unsubResume?.();
      unsubStatus();
      unsubEvent();
      client.disconnect();
    };
  }, [scenarioName, navigate]);
}
