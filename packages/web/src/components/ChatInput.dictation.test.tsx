// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatInput } from "./ChatInput.js";
import { loadDraft, saveDraft } from "../utils/drafts.js";

const transcription = vi.hoisted(() => ({
  resolve: undefined as ((result: { text: string }) => void) | undefined,
}));
vi.mock("../auth/AuthContext.js", () => ({ useOptionalAuth: () => ({ dictation: true }) }));
vi.mock("../api/index.js", () => ({
  api: {
    getSkills: async () => ({ skills: [] }),
    transcribeAudio: () => new Promise<{ text: string }>((resolve) => { transcription.resolve = resolve; }),
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;
let recorder: Recorder;
let grant: (stream: MediaStream) => void;
const onDraftChange = vi.fn();
const stream = { getTracks: () => [{ stop: vi.fn() }] } as unknown as MediaStream;

class Recorder {
  static isTypeSupported(): boolean { return true; }
  state = "inactive";
  onstop: (() => void) | null = null;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  constructor() { recorder = this; }
  start(): void { this.state = "recording"; }
  stop(): void {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["audio"]) });
    this.onstop?.();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  onDraftChange.mockClear();
  transcription.resolve = undefined;
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("MediaRecorder", Recorder);
  vi.stubGlobal("navigator", { mediaDevices: {
    getUserMedia: () => new Promise<MediaStream>((resolve) => { grant = resolve; }),
  } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function open(botId: string, isRoom = false): Promise<void> {
  await act(async () => root.render(
    <ChatInput botId={botId} isRoom={isRoom} botState="idle" onDraftChange={onDraftChange}
      onSend={() => true} onAbort={() => {}} />,
  ));
}

it.each(["permission", "recording", "transcription"] as const)(
  "keeps dictation in its original draft when switching during %s",
  async (stage) => {
    saveDraft("bot:b", "乙的草稿");
    await open("a");
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="语音输入"]')!.click());
    act(() => {
      const textarea = container.querySelector("textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "甲的草稿");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    if (stage === "permission") await open("b");
    await act(async () => grant(stream));
    if (stage === "recording") await open("b");
    act(() => recorder.stop());
    if (stage === "transcription") await open("b");
    await act(async () => transcription.resolve?.({ text: "  甲的语音  " }));
    expect(container.querySelector("textarea")?.value).toBe("乙的草稿");
    expect(loadDraft("bot:b")).toBe("乙的草稿");
    expect(loadDraft("bot:a")).toBe("甲的草稿 甲的语音");
    expect(onDraftChange).toHaveBeenCalledWith("bot:a", "甲的草稿 甲的语音");
    await open("a");
    expect(container.querySelector("textarea")?.value).toBe("甲的草稿 甲的语音");
  },
);

it("keeps direct and room drafts separate even when their ids match", async () => {
  await open("a");
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="语音输入"]')!.click());
  await act(async () => grant(stream));
  act(() => recorder.stop());
  await open("a", true);
  await act(async () => transcription.resolve?.({ text: "私聊的语音" }));
  expect(container.querySelector("textarea")?.value).toBe("");
  expect(loadDraft("room:a")).toBe("");
  expect(loadDraft("bot:a")).toBe("私聊的语音");
});

it("appends to the current draft when returning before transcription finishes", async () => {
  await open("a");
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="语音输入"]')!.click());
  await act(async () => grant(stream));
  act(() => recorder.stop());
  await open("b");
  saveDraft("bot:a", "后来写的字");
  await open("a");
  await act(async () => transcription.resolve?.({ text: "语音" }));
  expect(container.querySelector("textarea")?.value).toBe("后来写的字 语音");
  expect(loadDraft("bot:a")).toBe("后来写的字 语音");
});

it("preserves typed text in the current composer when draft storage is unavailable", async () => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("storage unavailable"); });
  await open("a");
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="语音输入"]')!.click());
  await act(async () => grant(stream));
  act(() => {
    const textarea = container.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "打的字");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    recorder.stop();
  });
  await act(async () => transcription.resolve?.({ text: "语音" }));
  expect(container.querySelector("textarea")?.value).toBe("打的字 语音");
});
