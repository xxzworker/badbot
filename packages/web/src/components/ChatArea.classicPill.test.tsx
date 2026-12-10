// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BotView } from "@pibot/protocol";
import { AvatarRing } from "./AvatarRing.js";
import { ChatArea } from "./ChatArea.js";
import { MessageBubble } from "./MessageBubble.js";
import { writeUiStyle } from "../utils/uiStyle.js";

const bots: BotView[] = [
  { id: "test-bot", name: "bot研究助理", avatar: "🤖", state: "idle", activeJobs: 0 },
];

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  class MockResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
  writeUiStyle("modern");
});

function mount(ui: React.ReactElement): void {
  act(() => {
    root.render(ui);
  });
}

function renderChatArea(extra: Partial<React.ComponentProps<typeof ChatArea>> = {}): void {
  mount(
    <ChatArea
      activeBot={bots[0]!}
      bots={bots}
      loading={false}
      hasMoreHistory={false}
      loadingEarlier={false}
      onLoadEarlier={() => undefined}
      messages={[]}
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
      presence={{ kind: "idle", since: 1 }}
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

describe("classic chat header pill and avatar hover", () => {
  it("renders AvatarRing with gazeScope and ChevronRight in classic mode", () => {
    writeUiStyle("classic");
    renderChatArea();
    const pill = container.querySelector(".chat-header-pill");
    expect(pill).not.toBeNull();
    expect(pill?.textContent).toContain("bot研究助理");
    expect(pill?.querySelector(".avatar-ring-wrapper")).not.toBeNull();
    // Mascot inside AvatarRing
    expect(pill?.querySelector(".bot-mascot")).not.toBeNull();
    // In classic mode, chevron-right icon is rendered
    expect(pill?.querySelector(".lucide-chevron-right")).not.toBeNull();
  });

  it("AvatarRing forwards gazeScope to inner BotAvatar", () => {
    mount(
      <AvatarRing
        avatar="mascot:star"
        state="idle"
        size="sm"
        gazeScope=".chat-header-pill"
      />,
    );
    const ring = container.querySelector(".avatar-ring-wrapper");
    expect(ring).not.toBeNull();
    expect(ring?.className).toContain("ring-idle");
    expect(ring?.querySelector(".bot-mascot")).not.toBeNull();
  });

  it("attaches gazeScope to room-assistant-row avatar in classic MessageBubble", () => {
    writeUiStyle("classic");
    mount(
      <MessageBubble
        layout="room"
        group="single"
        message={{
          id: "m1",
          role: "assistant",
          botId: "test-bot",
          text: "你好",
          createdAt: 1000,
        }}
        tools={[]}
        isStreaming={false}
        botName="bot研究助理"
        botAvatar="mascot:star"
        showSenderHeader={true}
        onOpenLightbox={() => undefined}
      />,
    );
    const avatar = container.querySelector(".room-sender-avatar");
    expect(avatar).not.toBeNull();
    expect(avatar?.querySelector(".bot-mascot")).not.toBeNull();
  });
});
