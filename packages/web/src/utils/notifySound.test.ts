import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@pibot/protocol";
import {
  NOTIFY_SOUND_KEY,
  readNotifySound,
  shouldPlayNotifySound,
  writeNotifySound,
  type NotifySoundInput,
} from "./notifySound.js";

function reply(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return { id: "m1", botId: "main", role: "assistant", text: "好的", createdAt: 0, ...overrides };
}

function input(overrides: Partial<NotifySoundInput> = {}): NotifySoundInput {
  return {
    message: reply(),
    key: "bot:main",
    enabled: true,
    hidden: false,
    activeKey: "bot:other",
    now: 10_000,
    lastAt: null,
    ...overrides,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("shouldPlayNotifySound", () => {
  it("chimes for a reply in another chat or a hidden tab", () => {
    expect(shouldPlayNotifySound(input())).toBe(true);
    expect(shouldPlayNotifySound(input({ activeKey: null }))).toBe(true);
    expect(shouldPlayNotifySound(input({ activeKey: "bot:main", hidden: true }))).toBe(true);
  });

  it("stays quiet while the owner looks at that chat or the switch is off", () => {
    expect(shouldPlayNotifySound(input({ activeKey: "bot:main" }))).toBe(false);
    expect(shouldPlayNotifySound(input({ enabled: false }))).toBe(false);
  });

  it("skips the owner's own messages, empty tool steps and NO_REPLY", () => {
    expect(shouldPlayNotifySound(input({ message: reply({ role: "user" }) }))).toBe(false);
    expect(shouldPlayNotifySound(input({ message: reply({ role: "system" }) }))).toBe(false);
    expect(shouldPlayNotifySound(input({ message: reply({ text: "  " }) }))).toBe(false);
    expect(shouldPlayNotifySound(input({ message: reply({ text: "NO_REPLY", origin: "wakeup" }) }))).toBe(false);
  });

  it("chimes for an image-only reply", () => {
    const message = reply({
      text: "",
      attachments: [{ kind: "image", url: "/media/x.png" }],
    });
    expect(shouldPlayNotifySound(input({ message }))).toBe(true);
  });

  it("plays at most once per 3s", () => {
    expect(shouldPlayNotifySound(input({ lastAt: 8_000 }))).toBe(false);
    expect(shouldPlayNotifySound(input({ lastAt: 7_000 }))).toBe(true);
  });
});

describe("notify sound switch", () => {
  it("defaults on and persists off", () => {
    const data = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
    });
    vi.stubGlobal("window", { dispatchEvent: vi.fn() });
    expect(readNotifySound()).toBe(true);
    writeNotifySound(false);
    expect(data.get(NOTIFY_SOUND_KEY)).toBe("off");
    expect(readNotifySound()).toBe(false);
  });
});
