import type { Dispatch, MutableRefObject } from "react";
import type { Attachment, BotId, BotView, RoomId } from "@pibot/protocol";
import type { ChatAction } from "../types.js";
import type { ToastApi } from "../ui/index.js";
import { RequestError, type WsClient } from "../connection/wsClient.js";
import { api } from "../api/index.js";

// First-session creation can cold-start a model before the server sends the acceptance ack.
const SEND_REQUEST_TIMEOUT_MS = 5 * 60_000;

interface UseChatSendParams {
  activeBotId: BotId | null;
  activeBot: BotView | null;
  activeRoomId: RoomId | null;
  clientRef: MutableRefObject<WsClient | null>;
  dispatch: Dispatch<ChatAction>;
  toast: ToastApi;
}

export function useChatSend({
  activeBotId,
  activeBot,
  activeRoomId,
  clientRef,
  dispatch,
  toast,
}: UseChatSendParams) {
  const handleSend = (text: string, attachments?: Attachment[]): boolean => {
    // False, not a silent return: the composer keeps the text and the draft until the message is really out.
    if (!activeBotId || !clientRef.current) return false;

    const clientId = `client-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const isRunning = activeBot?.state === "running";

    dispatch({
      type: "local.appendUserMessage",
      botId: activeBotId,
      text,
      clientId,
      delivery: isRunning ? "queued" : "sending",
      ...(attachments !== undefined ? { attachments } : {}),
    });

    clientRef.current
      .request(
        {
          type: "chat.send",
          botId: activeBotId,
          text,
          clientId,
          ...(attachments !== undefined ? { attachments } : {}),
        },
        SEND_REQUEST_TIMEOUT_MS,
      )
      .then(() => {
        dispatch({
          type: "local.presenceReceived",
          key: `bot:${activeBotId}`,
          botId: activeBotId,
        });
        if (!isRunning) {
          dispatch({
            type: "local.updateMessageDelivery",
            botId: activeBotId,
            clientId,
            delivery: "delivered",
          });
        }
      })
      .catch((err) => {
        console.error("Failed to send message:", err);
        dispatch({
          type: "local.updateMessageDelivery",
          botId: activeBotId,
          clientId,
          delivery: "failed",
        });
        // A refusal says why (e.g. no model key yet); a dropped connection only gets the red mark.
        if (err instanceof RequestError) dispatch({ type: "local.appendNotice", botId: activeBotId, text: err.message });
      });
    return true;
  };

  const handleSendRoom = (text: string, attachments?: Attachment[]): boolean => {
    if (!activeRoomId || !clientRef.current) return false;

    const clientId = `client-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    dispatch({
      type: "local.appendRoomUserMessage",
      roomId: activeRoomId,
      text,
      clientId,
      delivery: "sending",
      ...(attachments !== undefined ? { attachments } : {}),
    });

    clientRef.current
      .request(
        {
          type: "room.send",
          roomId: activeRoomId,
          text,
          clientId,
          ...(attachments !== undefined ? { attachments } : {}),
        },
        SEND_REQUEST_TIMEOUT_MS,
      )
      .then(() => {
        dispatch({
          type: "local.presenceReceived",
          key: `room:${activeRoomId}`,
        });
        dispatch({
          type: "local.updateMessageDelivery",
          roomId: activeRoomId,
          clientId,
          delivery: "delivered",
        });
      })
      .catch((err) => {
        console.error("Failed to send room message:", err);
        dispatch({
          type: "local.updateMessageDelivery",
          roomId: activeRoomId,
          clientId,
          delivery: "failed",
        });
        if (err instanceof RequestError) dispatch({ type: "local.appendNotice", roomId: activeRoomId, text: err.message });
      });
    return true;
  };

  const handleAbort = () => {
    if (!activeBotId || !clientRef.current) return;

    clientRef.current
      .request({ type: "chat.abort", botId: activeBotId })
      .then(() => {
        dispatch({ type: "local.appendNotice", botId: activeBotId, text: "已停止" });
      })
      .catch((err) => {
        console.error("Failed to abort turn:", err);
      });
  };

  const handleAbortRoom = () => {
    if (!activeRoomId || !clientRef.current) return;

    clientRef.current
      .request({ type: "room.abort", roomId: activeRoomId })
      .then(() => {
        dispatch({ type: "local.appendNotice", roomId: activeRoomId, text: "已停止" });
      })
      .catch((err) => {
        console.error("Failed to abort room:", err);
      });
  };

  const handleResetConversation = async (botId: BotId) => {
    if (!clientRef.current) throw new Error("未连接到服务器");
    await clientRef.current.request({ type: "chat.reset", botId });
  };

  const handleResetRoom = async (roomId: RoomId) => {
    try {
      await api.resetRoom(roomId);
      dispatch({ type: "room.reset", roomId });
      toast.success("已清空群聊记录");
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "清空群聊记录失败");
    }
  };

  const handleCompact = () => {
    if (!activeBotId || !clientRef.current) return;
    const botId = activeBotId;
    const busy = activeBot !== null && activeBot.state !== "idle";
    dispatch({ type: "local.setCompactPending", botId, pending: true });
    if (busy) {
      toast.info("已登记压缩，将在当前步骤完成后开始");
    }

    clientRef.current
      // When busy, compaction waits for the running tool/step to finish before summarizing.
      .request({ type: "chat.compact", botId }, 30 * 60_000)
      .then(() => {
        dispatch({ type: "local.setCompactPending", botId, pending: false });
        toast.success("上下文已压缩");
      })
      .catch((err: unknown) => {
        dispatch({ type: "local.setCompactPending", botId, pending: false });
        toast.error(err instanceof Error ? err.message : "压缩上下文失败");
      });
  };

  return {
    handleSend,
    handleSendRoom,
    handleAbort,
    handleAbortRoom,
    handleResetConversation,
    handleResetRoom,
    handleCompact,
  };
}
