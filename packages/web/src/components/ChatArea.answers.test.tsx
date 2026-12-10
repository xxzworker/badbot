import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Attachment } from "@pibot/protocol";
const captured = vi.hoisted(() => ({ send: undefined as ((text: string, attachments?: Attachment[]) => boolean | Promise<boolean>) | undefined }));
vi.mock("./ChatInput.js", () => ({
  ChatInput: (props: { onSend: NonNullable<typeof captured.send> }) => { captured.send = props.onSend; return null; },
}));
import { ChatArea } from "./ChatArea.js";

it("waits for the typed answer acknowledgement and propagates rejection to the composer", async () => {
  let reject = (_error: Error): void => {};
  const answer = new Promise<void>((_resolve, rejectAnswer) => { reject = rejectAnswer; });
  const onAnswerAsk = vi.fn(() => answer);
  const bot = { id: "b", name: "管家", state: "idle" as const, activeJobs: 0 };
  renderToStaticMarkup(<ChatArea activeBot={bot} bots={[bot]} messages={[]} toolsMap={{}} jobs={[]} approvals={[]}
    asks={[{ askId: "ask", botId: "b", question: "选哪个？", options: ["甲", "乙"] }]} secretRequests={[]}
    silentTurns={[]} plan={null} wakeups={[]} connectionStatus="connected" streamingMessageId={null}
    loading={false} hasMoreHistory={false} loadingEarlier={false} onLoadEarlier={() => {}} showSilentHistory={false}
    onToggleSilentHistory={() => {}} onToggleSidebar={() => {}} onCompactContext={() => {}}
    onSend={() => true} onAbort={() => {}} onStopJob={async () => {}} onRespondApproval={async () => {}}
    onRespondAsk={async () => {}} onAnswerAsk={onAnswerAsk} onRespondSecret={async () => {}}
    onOpenLightbox={() => {}} onReconnect={() => {}} onDraftChange={() => {}}
  />);
  const result = captured.send?.(" 用户回答 ");
  expect(onAnswerAsk).toHaveBeenCalledWith("ask", "用户回答");
  expect(result).toBeInstanceOf(Promise);
  const failed = expect(result).rejects.toThrow("offline");
  reject(new Error("offline"));
  await failed;
});
