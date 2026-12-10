// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";

const uploads = vi.hoisted(() => ({
  pending: [] as ((attachment: { kind: "image"; url: string; name?: string }) => void)[],
}));

// The mic shows only when speech-to-text is configured.
vi.mock("../auth/AuthContext.js", () => ({ useOptionalAuth: () => ({ dictation: true }) }));

vi.mock("../api/index.js", () => ({
  api: {
    getSkills: () => Promise.resolve({ skills: [] }),
    uploadMedia: (file: File) =>
      new Promise<{ kind: "image"; url: string; name?: string }>((resolve) => {
        uploads.pending.push((attachment) => resolve({ ...attachment, name: file.name }));
      }),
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

async function open(
  botId: string,
  onSend: () => boolean = () => true,
  editingText?: string,
  referenceAttachment?: { key: `bot:${string}`; attachment: { kind: "image"; url: string; name?: string } },
): Promise<void> {
  await act(async () => {
    root.render(
      <ChatInput
        botId={botId}
        botName={botId}
        botState="idle"
        {...(editingText !== undefined ? { editingText } : {})}
        {...(referenceAttachment !== undefined ? { referenceAttachment } : {})}
        onDraftChange={() => {}}
        onSend={onSend}
        onAbort={() => {}}
      />,
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
}

function chipNames(): string[] {
  return Array.from(container.querySelectorAll(".attachment-chip-name")).map(
    (el) => el.textContent ?? "",
  );
}

async function pickFile(name: string): Promise<void> {
  const input = container.querySelector<HTMLInputElement>('input[type="file"]');
  if (input === null) throw new Error("no file input");
  const file = new File(["x"], name, { type: "image/png" });
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  // Async: an image is normalized (re-encoded when the browser can) before its upload starts.
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function finishUpload(name: string): Promise<void> {
  await act(async () => {
    const resolve = uploads.pending.shift();
    if (resolve === undefined) throw new Error("no upload in flight");
    resolve({ kind: "image", url: `/media/${name}` });
    await Promise.resolve();
  });
}

describe("ChatInput attachment drafts", () => {
  it("keeps a pending attachment with the conversation it was added to", async () => {
    await open("bot-x");
    await pickFile("图一.png");
    await finishUpload("图一.png");
    expect(chipNames()).toEqual(["图一.png"]);

    await open("bot-y");
    expect(chipNames()).toEqual([]);

    await open("bot-x");
    expect(chipNames()).toEqual(["图一.png"]);
  });

  it("sends the upload to its own chat when the reader switches mid-upload", async () => {
    await open("bot-x");
    await pickFile("慢.png");
    await open("bot-y");
    await finishUpload("慢.png");

    // The chip must not surface in the chat now on screen …
    expect(chipNames()).toEqual([]);
    // … but the draft it was added to still has it.
    await open("bot-x");
    expect(chipNames()).toEqual(["慢.png"]);
  });

  it("does not bring back an attachment that was removed", async () => {
    await open("bot-x");
    await pickFile("图一.png");
    await finishUpload("图一.png");
    act(() => {
      container.querySelector(".btn-remove-attachment")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(chipNames()).toEqual([]);

    await open("bot-y");
    await open("bot-x");
    expect(chipNames()).toEqual([]);
  });

  it("does not bring back an attachment that was sent", async () => {
    await open("bot-x");
    await pickFile("图一.png");
    await finishUpload("图一.png");
    act(() => {
      container.querySelector(".composer-action-btn.is-send")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(chipNames()).toEqual([]);

    await open("bot-y");
    await open("bot-x");
    expect(chipNames()).toEqual([]);
  });

  it("adds a referenced image to the open composer without uploading it", async () => {
    await open("bot-x", () => true, undefined, {
      key: "bot:bot-x",
      attachment: { kind: "image", url: "/media/reference.png", name: "reference.png" },
    });
    expect(chipNames()).toEqual(["reference.png"]);

    await open("bot-x");
    expect(chipNames()).toEqual(["reference.png"]);
  });
});


it("keeps text inserted for editing when switching conversations", async () => {
  await open("bot-x", () => true, "修改后的草稿");
  expect(container.querySelector("textarea")?.value).toBe("修改后的草稿");
  await open("bot-y");
  await open("bot-x");
  expect(container.querySelector("textarea")?.value).toBe("修改后的草稿");
});
