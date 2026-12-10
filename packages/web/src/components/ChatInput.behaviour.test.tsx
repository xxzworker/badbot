// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";

const uploads = vi.hoisted(() => ({
  pending: [] as ((attachment: { kind: "image" | "file"; url: string }) => void)[],
}));

// The mic shows only when speech-to-text is configured.
vi.mock("../auth/AuthContext.js", () => ({ useOptionalAuth: () => ({ dictation: true }) }));

vi.mock("../api/index.js", () => ({
  api: {
    getSkills: () => Promise.resolve({ skills: [] }),
    // A test resolves this by hand, so the in-flight upload state can be inspected.
    uploadMedia: () =>
      new Promise<{ kind: "image" | "file"; url: string }>((resolve) => {
        uploads.pending.push(resolve);
      }),
  },
}));

// A recorder that can be switched on from a test without touching getUserMedia / MediaRecorder.
vi.mock("../hooks/useRecorder.js", () => ({
  MAX_RECORDING_SECONDS: 120,
  recorderErrorMessage: () => "录音失败",
  useRecorder: () => {
    const [isRecording, setRecording] = React.useState(false);
    return {
      isRecording,
      isUploading: false,
      elapsedSeconds: 0,
      start: () => setRecording(true),
      stop: () => setRecording(false),
    };
  },
}));

import { ChatInput } from "./ChatInput.js";
import type { BotView } from "@pibot/protocol";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  // Desktop: `(hover: hover)` is what decides whether focus may return to the box.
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
  uploads.pending.length = 0;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

interface Mounted {
  onSend: ReturnType<typeof vi.fn>;
  onDraftChange: ReturnType<typeof vi.fn>;
  textarea: () => HTMLTextAreaElement;
}

async function mount(options: { sent?: boolean; roomMembers?: BotView[] } = {}): Promise<Mounted> {
  const onSend = vi.fn(() => options.sent ?? true);
  const onDraftChange = vi.fn();
  await act(async () => {
    root.render(
      <ChatInput
        botId="bot-x"
        botName="管家"
        botState="idle"
        {...(options.roomMembers !== undefined
          ? { isRoom: true, roomMembers: options.roomMembers }
          : {})}
        onDraftChange={onDraftChange}
        onSend={onSend}
        onAbort={() => {}}
      />,
    );
  });
  // The auth-state promise decides whether the mic exists; let it settle.
  await act(async () => {
    await Promise.resolve();
  });
  return {
    onSend,
    onDraftChange,
    textarea: () => {
      const el = container.querySelector<HTMLTextAreaElement>(".composer-textarea");
      if (el === null) throw new Error("no textarea");
      return el;
    },
  };
}

function type(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  if (setter === undefined) throw new Error("no value setter");
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function click(el: Element | null): void {
  if (el === null) throw new Error("nothing to click");
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

describe("ChatInput draft", () => {
  it("keeps the text and the draft when the send never leaves", async () => {
    const { textarea, onDraftChange } = await mount({ sent: false });
    const el = textarea();
    type(el, "离线时写的话");
    expect(localStorage.getItem("pibot_draft_bot-x")).toBe("离线时写的话");

    click(container.querySelector(".composer-action-btn.is-send"));
    expect(el.value).toBe("离线时写的话");
    expect(onDraftChange).not.toHaveBeenCalledWith("bot:bot-x", "");
    expect(localStorage.getItem("pibot_draft_bot-x")).toBe("离线时写的话");
  });

  it("clears text and draft once the send is accepted", async () => {
    const { textarea, onSend } = await mount({ sent: true });
    const el = textarea();
    type(el, "发出去了");
    click(container.querySelector(".composer-action-btn.is-send"));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(el.value).toBe("");
    expect(localStorage.getItem("pibot_draft_bot-x")).toBeNull();
  });
});

describe("ChatInput recording", () => {
  it("keeps the stop control while text is typed during a recording", async () => {
    const { textarea } = await mount();
    click(container.querySelector(".composer-action-btn.is-mic"));
    expect(container.querySelector(".composer-action-btn.is-listening")?.getAttribute("aria-label")).toBe("停止语音输入");

    type(textarea(), "录音期间打的字");

    const listening = container.querySelector(".composer-action-btn.is-listening");
    expect(listening?.getAttribute("aria-label")).toBe("停止语音输入");
    expect(container.querySelectorAll(".composer-action-btn").length).toBe(1);
  });
});

describe("ChatInput emoji focus", () => {
  it("keeps the caret in the textarea when a smile is pressed and picked", async () => {
    const { textarea } = await mount();
    const el = textarea();
    act(() => el.focus());
    const smile = container.querySelector(".composer-smile-btn");
    act(() => {
      smile?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });
    click(smile);
    const option = container.querySelector(".composer-emoji-option");
    if (option === null) throw new Error("picker did not open");
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    act(() => {
      option.dispatchEvent(press);
    });
    expect(press.defaultPrevented).toBe(true);
    click(option);
    act(() => el.focus());
    expect(el.value).toBe("😊");
  });

  it("returns focus to the box when Escape closes the picker", async () => {
    const { textarea } = await mount();
    const el = textarea();
    act(() => el.focus());
    click(container.querySelector(".composer-smile-btn"));
    expect(container.querySelector(".composer-emoji-picker")).not.toBeNull();
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector(".composer-emoji-picker")).toBeNull();
    expect(document.activeElement).toBe(el);
  });
});

describe("ChatInput focus ring", () => {
  const box = () => {
    const el = container.querySelector(".composer-container");
    if (el === null) throw new Error("no composer");
    return el;
  };

  it("marks the box as keyboard-focused only when the keyboard put the caret there", async () => {
    const { textarea } = await mount();
    const el = textarea();
    act(() => el.blur());

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    });
    act(() => el.focus());
    expect(box().classList.contains("is-keyboard-focus")).toBe(true);

    act(() => el.blur());
    expect(box().classList.contains("is-keyboard-focus")).toBe(false);

    act(() => {
      window.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    });
    act(() => el.focus());
    expect(box().classList.contains("is-keyboard-focus")).toBe(false);
  });
});

describe("ChatInput mention avatars", () => {
  const member = (id: string, name: string): BotView => ({ id, name, state: "idle", activeJobs: 0 });

  it("gives every member the same hashed mascot the sidebar shows", async () => {
    const { textarea } = await mount({ roomMembers: [member("bot-1", "一号"), member("bot-2", "二号")] });
    // "bot-1" hashes to the hex mascot, "bot-2" to boost: a shared fallback would paint both hex.
    type(textarea(), "@");
    const rows = container.querySelectorAll(".composer-mention-item");
    expect(rows.length).toBe(3); // 所有人 + 一号 + 二号
    expect(rows[1]?.querySelector(".composer-mention-avatar svg")?.getAttribute("class")).toContain("mascot-hex");
    expect(rows[2]?.querySelector(".composer-mention-avatar svg")?.getAttribute("class")).toContain("mascot-boost");
  });

  it("keeps the emoji avatars the bots picked", async () => {
    const { textarea } = await mount({
      roomMembers: [{ ...member("bot-1", "一号"), avatar: "🦉" }],
    });
    type(textarea(), "@");
    const rows = container.querySelectorAll(".composer-mention-item");
    expect(rows[1]?.querySelector(".composer-mention-avatar")?.textContent).toBe("🦉");
  });
});

describe("ChatInput upload button", () => {
  function pickFile(name: string): void {
    const input = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (input === null) throw new Error("no file input");
    const file = new File(["x"], name, { type: "image/png" });
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    act(() => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  it("keeps the send slot while an upload is in flight, never falling back to the mic", async () => {
    const { textarea } = await mount();
    pickFile("慢.png");
    await act(async () => {
      await Promise.resolve();
    });

    const button = () => container.querySelector(".composer-action-btn");
    expect(button()?.getAttribute("aria-label")).toBe("文件上传中");
    expect(button()?.classList.contains("is-send")).toBe(true);
    expect(button()?.classList.contains("is-mic")).toBe(false);
    expect(button()?.hasAttribute("disabled")).toBe(true);

    // Typing during the upload must not swap the button either.
    type(textarea(), "上传时打的字");
    expect(button()?.getAttribute("aria-label")).toBe("文件上传中");

    await act(async () => {
      uploads.pending.shift()?.({ kind: "image", url: "/media/x.png" });
      await Promise.resolve();
    });
    expect(button()?.getAttribute("aria-label")).toBe("发送消息");
  });
});
