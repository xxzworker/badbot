// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import type { ChatMessage } from "../types.js";
import { completedReplyAnnouncement } from "../utils/liveAnnouncement.js";
import { LiveReplyRegion } from "./LiveReplyRegion.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function message(id: string, role: ChatMessage["role"], text: string): ChatMessage {
  return { id, botId: "bot-guanjia", role, text, createdAt: 0 };
}
const name = (): string => "管家";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

/**
 * The chat as it is mounted today: the stream (whose text changes on every delta) sits in its own
 * container and the only live region is the small status region next to it.
 */
function Chat({ messages, streamingMessageId }: { messages: ChatMessage[]; streamingMessageId: string | null }) {
  return (
    <div>
      <div className="chat-messages-scroll">
        <div className="messages-stream">
          {messages.map((m) => (
            <div key={m.id} className={m.role === "assistant" ? "assistant-bubble" : "user-bubble"}>
              {m.text}
            </div>
          ))}
        </div>
      </div>
      <LiveReplyRegion text={completedReplyAnnouncement(messages, streamingMessageId, name)} />
    </div>
  );
}

const render = (element: React.ReactElement) => act(async () => root.render(element));

describe("LiveReplyRegion", () => {
  it("is a polite status region and nothing else", async () => {
    await render(<LiveReplyRegion text="管家 回复了：周日多云。" />);
    const region = container.querySelector('[role="status"]');
    expect(region).not.toBeNull();
    expect(region?.getAttribute("aria-live")).toBeNull(); // role=status already means polite
    expect(region?.className).toContain("sr-only");
    expect(region?.textContent).toBe("管家 回复了：周日多云。");
  });

  it("stays outside the stream, so streaming deltas never enter the live region", async () => {
    const user = message("m1", "user", "帮我看看周末天气");
    let region = container.querySelector('[role="status"]');
    expect(region).toBeNull();

    for (const delta of ["周", "周日", "周日多云。18–24°C。"]) {
      await render(<Chat messages={[user, message("m2", "assistant", delta)]} streamingMessageId="m2" />);
      region = container.querySelector('[role="status"]');
      // The stream shows the growing text…
      expect(container.querySelector(".messages-stream")?.textContent).toContain(delta);
      // …but the live region is empty and is not an ancestor of the stream.
      expect(region?.textContent).toBe("");
      expect(region?.contains(container.querySelector(".messages-stream"))).toBe(false);
    }

    await render(<Chat messages={[user, message("m2", "assistant", "周日多云。18–24°C。")]} streamingMessageId={null} />);
    region = container.querySelector('[role="status"]');
    expect(region?.textContent).toBe("管家 回复了：周日多云。");
  });
});
