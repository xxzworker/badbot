import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { BotView } from "@pibot/protocol";
import type { Presence } from "../types.js";
import { presenceFromActivity } from "../utils/presence.js";
import { defaultMascotId } from "./BotAvatar.js";
import { ChatArea } from "./ChatArea.js";

const bots: BotView[] = [
  { id: "hard", name: "健壮性", state: "idle", activeJobs: 0 },
  { id: "lead", name: "统筹", state: "idle", activeJobs: 0 },
];

type Props = React.ComponentProps<typeof ChatArea>;

function render(presence: Presence, extra: Partial<Props> = {}): string {
  return renderToStaticMarkup(
    <ChatArea
      activeBot={bots[0]!}
      bots={bots}
      loading={false}
      hasMoreHistory={false}
      loadingEarlier={false}
      onLoadEarlier={() => undefined}
      messages={[{
        id: "peer-request",
        botId: "hard",
        role: "user",
        origin: "bot",
        fromBotId: "lead",
        text: "[来自 统筹 的消息]\n请检查失败路径",
        createdAt: 1,
      }]}
      toolsMap={{}}
      jobs={[]}
      approvals={[]}
      asks={[]}
      secretRequests={[]}
      silentTurns={[]}
      plan={null}
      wakeups={[]}
      connectionStatus="connected"
      streamingMessageId={null}
      showSilentHistory={false}
      presence={presence}
      onToggleSilentHistory={() => undefined}
      onToggleSidebar={() => undefined}
      onCompactContext={() => undefined}
      onSend={() => true}
      onAbort={() => undefined}
      onStopJob={async () => undefined}
      onRespondApproval={async () => undefined}
      onRespondAsk={async () => undefined}
      onRespondSecret={async () => undefined}
      onOpenLightbox={() => undefined}
      onReconnect={() => undefined}
      onDraftChange={() => undefined}
      {...extra}
    />,
  );
}

describe("activity beside a folded bot exchange", () => {
  it.each<[Presence, string]>([
    [{ kind: "thinking", since: 1 }, "思考中"],
    [{ kind: "working", label: "正在检查", since: 1 }, "正在检查"],
    [{ kind: "replying", since: 1 }, "正在回复"],
  ])("keeps the current bot's activity visible: %s", (presence, label) => {
    const html = render(presence, { streamingMessageId: "peer-reply" });
    expect(html).toContain('class="bot-thread-row"');
    expect(html).toContain('class="activity-line"');
    expect(html).toContain(`class="activity-line-text">${label}</span>`);
  });

  it("shows a safe, explicit label while waiting for another bot", () => {
    const presence = presenceFromActivity(
      { kind: "waiting_bot", label: "等 统筹：正在运行 bash: /private/path", since: 1 },
      "hard",
    );
    const html = render(presence);
    expect(html).toContain('class="bot-thread-row"');
    expect(html).toContain('class="activity-line-text">等待其他助手回复</span>');
    expect(html).not.toContain("/private/path");
  });

  it("hides the activity when the current bot is idle", () => {
    const html = render({ kind: "idle", since: 1 });
    expect(html).toContain('class="bot-thread-row"');
    expect(html).not.toContain('class="activity-line"');
  });

  it("keeps the line while the turn is still busy after a missed activity", () => {
    const html = render({ kind: "idle", since: 1 }, {
      activeBot: { ...bots[0]!, state: "running" },
    });
    expect(html).toContain('class="activity-line-text">思考中</span>');
  });

  it("keeps the waiting line beside an owner confirmation card", () => {
    const html = render({ kind: "waiting", label: "等待确认", since: 1 }, {
      approvals: [{ approvalId: "approval-1", botId: "hard", command: "pnpm test", reason: "运行测试" }],
    });
    expect(html).toContain("运行测试");
    expect(html).toContain('class="activity-line-text">等待确认</span>');
  });

  it("draws the bot's own default mascot in the line, matching its bubbles", () => {
    const html = render({ kind: "thinking", since: 1 });
    const line = html.slice(html.indexOf('class="activity-line"'));
    expect(line).toContain(`mascot-${defaultMascotId("hard")}`);
  });
});
