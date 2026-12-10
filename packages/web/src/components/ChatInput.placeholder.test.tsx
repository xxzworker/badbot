// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";

vi.mock("../api/index.js", () => ({
  api: {
    getSkills: () => Promise.resolve({ skills: [] }),
    uploadMedia: () => Promise.resolve({ kind: "image", url: "blob:x" }),
  },
}));

vi.mock("../hooks/useRecorder.js", () => ({
  MAX_RECORDING_SECONDS: 120,
  recorderErrorMessage: () => "录音失败",
  useRecorder: () => ({
    isRecording: false,
    isUploading: false,
    elapsedSeconds: 0,
    start: () => {},
    stop: () => {},
  }),
}));

import { ChatInput } from "./ChatInput.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(hover: hover)",
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
  localStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

interface PlaceholderOptions {
  botId?: string | null;
  isRoom?: boolean | undefined;
  placeholder?: string | undefined;
}

async function placeholder(options: PlaceholderOptions = {}): Promise<string> {
  await act(async () => {
    root.render(
      <ChatInput
        botId={options.botId === undefined ? "bot-x" : options.botId}
        botName="管家"
        botState="idle"
        {...(options.isRoom !== undefined ? { isRoom: options.isRoom } : {})}
        {...(options.placeholder !== undefined ? { placeholder: options.placeholder } : {})}
        onDraftChange={() => {}}
        onSend={() => true}
        onAbort={() => {}}
      />,
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
  const box = container.querySelector<HTMLTextAreaElement>(".composer-textarea");
  if (box === null) throw new Error("no textarea");
  return box.getAttribute("placeholder") ?? "";
}

describe("ChatInput placeholder", () => {
  it("names the bot and says you send it messages, not questions", async () => {
    expect(await placeholder()).toBe("给 管家 发消息");
  });

  it("says the room receives the message when several bots are listening", async () => {
    expect(await placeholder({ isRoom: true, botId: null })).toBe("给群里发消息");
  });

  it("lets the chat area replace the copy while an ask waits for an answer", async () => {
    expect(await placeholder({ placeholder: "输入回答，或说点别的…" })).toBe("输入回答，或说点别的…");
  });
});
