import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Attachment } from "@pibot/protocol";
const captured = vi.hoisted(() => ({ retry: undefined as (() => void) | undefined }));
vi.mock("./MessageBubble.js", () => ({
  senderBotOf: () => undefined,
  MessageBubble: ({ isLastAssistant, onRetryMessage }: { isLastAssistant?: boolean; onRetryMessage?: () => void }) => {
    if (isLastAssistant) captured.retry = onRetryMessage;
    return null;
  },
}));
import { ChatArea } from "./ChatArea.js";

it.each(["请检查附件", ""])("retries the original attachments with user text %j", (text) => {
  const onSend = vi.fn(() => true);
  const attachments: Attachment[] = [{ kind: "image", url: "/media/example.png" }];
  const bot = { id: "b", name: "管家", state: "idle" as const, activeJobs: 0 };
  renderToStaticMarkup(<ChatArea activeBot={bot} bots={[bot]} messages={[
    { id: "u", botId: "b", role: "user", text, attachments, createdAt: 1 },
    { id: "a", botId: "b", role: "assistant", text: "我看一下", createdAt: 2 },
  ]} loading={false} hasMoreHistory={false} loadingEarlier={false} onLoadEarlier={() => {}}
    toolsMap={{}} jobs={[]} approvals={[]} asks={[]} secretRequests={[]} silentTurns={[]} plan={null} wakeups={[]}
    connectionStatus="connected" streamingMessageId={null} showSilentHistory={false}
    onToggleSilentHistory={() => {}} onToggleSidebar={() => {}} onCompactContext={() => {}}
    onSend={onSend} onAbort={() => {}} onStopJob={async () => {}} onRespondApproval={async () => {}}
    onRespondAsk={async () => {}} onRespondSecret={async () => {}} onOpenLightbox={() => {}} onReconnect={() => {}} onDraftChange={() => {}}
  />);
  captured.retry?.();
  expect(onSend).toHaveBeenCalledWith(text, attachments);
});
