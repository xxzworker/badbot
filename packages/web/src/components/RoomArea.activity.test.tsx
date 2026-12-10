import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { BotView, JobView, RoomView } from "@pibot/protocol";
import type { Presence } from "../types.js";
import { RoomArea } from "./RoomArea.js";

const bots: BotView[] = [
  { id: "ops", name: "运维", state: "idle", activeJobs: 1 },
  { id: "lead", name: "统筹", state: "idle", activeJobs: 0 },
];

const room: RoomView = {
  id: "weekend",
  name: "周末出游",
  memberIds: ["ops", "lead"],
  adminId: "lead",
  speakingBotIds: [],
  queue: [],
  paused: false,
};

function render(presence: Presence, jobs: JobView[] = []): string {
  return renderToStaticMarkup(
    <RoomArea
      room={room}
      bots={bots}
      loading={false}
      hasMoreHistory={false}
      loadingEarlier={false}
      onLoadEarlier={() => undefined}
      messages={[{ id: "u1", botId: "", roomId: "weekend", role: "user", text: "@所有人 周末去哪", origin: "human", createdAt: 1 }]}
      toolsMap={{}}
      approvals={[]}
      asks={[]}
      secretRequests={[]}
      connectionStatus="connected"
      streamingMessageId={null}
      onToggleSidebar={() => undefined}
      onEditRoom={() => undefined}
      onDeleteRoom={() => undefined}
      onSend={() => true}
      onDraftChange={() => undefined}
      onAbort={() => undefined}
      onRespondApproval={async () => undefined}
      onRespondAsk={async () => undefined}
      onRespondSecret={async () => undefined}
      onOpenLightbox={() => undefined}
      onReconnect={() => undefined}
      presence={presence}
      jobs={jobs}
    />,
  );
}

describe("room activity line", () => {
  it("names the member that is working right now", () => {
    const html = render({ kind: "working", label: "正在查路况", botId: "ops", since: 1 });
    expect(html).toContain('class="activity-line"');
    expect(html).toContain("运维 正在查路况");
  });

  it("stays quiet when no member is in a turn and no job started here runs", () => {
    const html = render({ kind: "idle", since: 1 });
    expect(html).not.toContain('class="activity-line"');
    expect(html).not.toContain("后台任务列表");
    expect(html).not.toContain("跑完");
  });

  it("waits on a background job started in this room, without turning the composer into a stop button", () => {
    const job = { id: "j1", botId: "ops", roomId: "weekend", kind: "shell", title: "查天气", status: "running", startedAt: 1 } as JobView;
    const html = render({ kind: "idle", since: 1 }, [job]);
    expect(html).toContain('class="activity-line"');
    expect(html).toContain("运维 等「查天气」跑完");
    expect(html).not.toContain("停止回复");
  });
});
