import { useCallback, type Dispatch, type MutableRefObject } from "react";
import type { BotId, JobId, ReactionEmoji, RoomId } from "@pibot/protocol";
import type { ApprovalAnswer, ChatAction } from "../types.js";
import type { WsClient } from "../connection/wsClient.js";
import { reactRequest } from "../utils/reactions.js";

interface UseCardHandlersParams {
  activeBotId: BotId | null;
  activeRoomId: RoomId | null;
  clientRef: MutableRefObject<WsClient | null>;
  dispatch: Dispatch<ChatAction>;
}

export function useCardHandlers({
  activeBotId,
  activeRoomId,
  clientRef,
  dispatch,
}: UseCardHandlersParams) {
  const handleStopJob = async (jobId: JobId): Promise<void> => {
    if (!clientRef.current) throw new Error("尚未连接到服务器");
    await clientRef.current.request({ type: "job.stop", jobId });
  };

  const handleRespondApproval = async (approvalId: string, decision: ApprovalAnswer): Promise<void> => {
    if (!clientRef.current) throw new Error("尚未连接到服务器");
    await clientRef.current.request({ type: "approval.respond", approvalId, decision });
  };

  const handleReact = useCallback(
    (messageId: string, emoji: ReactionEmoji) => {
      const client = clientRef.current;
      if (!client) return;
      const request = reactRequest({ botId: activeBotId, roomId: activeRoomId }, messageId, emoji);
      if (!request) return;
      client.request(request).catch((err) => {
        console.error("Failed to react to message:", err);
      });
    },
    [activeBotId, activeRoomId],
  );

  const handleDismissApproval = (approvalId: string) => {
    dispatch({ type: "local.dismissApproval", approvalId });
  };

  const handleRespondAsk = async (askId: string, answer: string): Promise<void> => {
    if (!clientRef.current) throw new Error("尚未连接到服务器");
    await clientRef.current.request({ type: "ask.respond", askId, answer });
  };

  const handleAnswerAsk = async (askId: string, text: string): Promise<void> => {
    const botId = activeBotId;
    if (!botId || !clientRef.current) throw new Error("尚未连接到服务器");
    // A typed answer is the owner's own message, not just a tool result. Put it in the transcript
    // now; nothing else echoes it, so it used to appear only after a reload.
    const clientId = `client-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    dispatch({ type: "local.appendUserMessage", botId, text, clientId, delivery: "sending" });
    try {
      await clientRef.current.request({ type: "ask.respond", askId, answer: text });
      dispatch({ type: "local.updateMessageDelivery", botId, clientId, delivery: "delivered" });
    } catch (error) {
      dispatch({ type: "local.updateMessageDelivery", botId, clientId, delivery: "failed" });
      throw error;
    }
  };

  const handleRespondSecret = async (secretId: string, decision: "provided" | "cancelled", value?: string): Promise<void> => {
    if (!clientRef.current) throw new Error("尚未连接到服务器");
    await clientRef.current.request({ type: "secret.respond", secretId, decision, ...(value !== undefined ? { value } : {}) });
  };

  const handleRespondHandover = async (handoverId: string, decision: "returned" | "cancelled"): Promise<void> => {
    if (!clientRef.current) throw new Error("尚未连接到服务器");
    await clientRef.current.request({ type: "browser.handover.respond", handoverId, decision });
  };
  const handleTakeBrowser = async (): Promise<void> => {
    if (!clientRef.current) throw new Error("尚未连接到服务器");
    await clientRef.current.request({ type: "browser.take" });
  };

  return {
    handleStopJob,
    handleRespondApproval,
    handleReact,
    handleDismissApproval,
    handleRespondAsk,
    handleAnswerAsk,
    handleRespondSecret,
    handleRespondHandover,
    handleTakeBrowser,
  };
}
