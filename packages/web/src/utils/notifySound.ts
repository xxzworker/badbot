import { useCallback, useSyncExternalStore } from "react";
import { isSilentReply, type ChatMessage } from "@pibot/protocol";

/** Per-browser switch for the soft chime on bot replies; on unless turned off. */
export const NOTIFY_SOUND_KEY = "pibot.notifySound";
const CHANGE_EVENT = "pibot:notify-sound";
/** At most one chime in this window, however many replies arrive. */
export const NOTIFY_SOUND_GAP_MS = 3000;

export function readNotifySound(): boolean {
  try {
    return localStorage.getItem(NOTIFY_SOUND_KEY) !== "off";
  } catch {
    return true;
  }
}

export function writeNotifySound(on: boolean): void {
  try {
    localStorage.setItem(NOTIFY_SOUND_KEY, on ? "on" : "off");
  } catch {
    // Private mode / storage full: the choice just does not persist.
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function subscribe(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent): void => {
    if (event.key === NOTIFY_SOUND_KEY) onChange();
  };
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

export function useNotifySound(): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(subscribe, readNotifySound, () => true);
  const setOn = useCallback((next: boolean) => writeNotifySound(next), []);
  return [on, setOn];
}

export interface NotifySoundInput {
  /** the finished message (message.end); history pages never pass through here */
  message: ChatMessage;
  /** the message's conversation, e.g. "bot:main" / "room:r1" */
  key: string;
  enabled: boolean;
  /** document.hidden */
  hidden: boolean;
  /** the conversation on screen; null when none is open */
  activeKey: string | null;
  now: number;
  /** when the last chime played; null if never */
  lastAt: number | null;
}

/** A finished, visible bot reply the owner is not looking at, and no chime in the last 3s. */
export function shouldPlayNotifySound(input: NotifySoundInput): boolean {
  const { message } = input;
  if (!input.enabled || message.role !== "assistant") return false;
  const hasAttachments = (message.attachments?.length ?? 0) > 0;
  if (!hasAttachments && (message.text.trim() === "" || isSilentReply(message.text))) return false;
  if (!input.hidden && input.activeKey === input.key) return false;
  return input.lastAt === null || input.now - input.lastAt >= NOTIFY_SOUND_GAP_MS;
}

let chimeUrl: string | null = null;

/**
 * The soft two-note chime (A5 then E6, 90 ms apart, each fading over 0.4 s) as a tiny WAV, built once
 * in about a millisecond. An <audio> element plays it off the main thread; an AudioContext took
 * ~150 ms to build, which stalled whatever click or idle moment woke it.
 */
function buildChime(): string {
  const rate = 22050;
  const samples = Math.round(rate * 0.52);
  const data = new DataView(new ArrayBuffer(44 + samples * 2));
  const ascii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) data.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, "RIFF");
  data.setUint32(4, 36 + samples * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  data.setUint32(16, 16, true);
  data.setUint16(20, 1, true); // PCM
  data.setUint16(22, 1, true); // mono
  data.setUint32(24, rate, true);
  data.setUint32(28, rate * 2, true);
  data.setUint16(32, 2, true);
  data.setUint16(34, 16, true);
  ascii(36, "data");
  data.setUint32(40, samples * 2, true);
  const notes = [
    { frequency: 880, at: 0 },
    { frequency: 1318.5, at: 0.09 },
  ];
  for (let i = 0; i < samples; i += 1) {
    const t = i / rate;
    let value = 0;
    for (const note of notes) {
      const local = t - note.at;
      if (local < 0 || local > 0.42) continue;
      // 15 ms rise to the peak, then an exponential fade to silence by 0.4 s.
      const envelope = local < 0.015 ? local / 0.015 : Math.exp(-(local - 0.015) * 17);
      value += Math.sin(2 * Math.PI * note.frequency * local) * envelope * 0.06;
    }
    data.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, value)) * 32767), true);
  }
  return URL.createObjectURL(new Blob([data.buffer], { type: "audio/wav" }));
}

/** Plays the chime; silent if the browser blocks audio (no gesture on the page yet). */
export function playNotifySound(): void {
  if (typeof Audio !== "function" || typeof URL.createObjectURL !== "function") return;
  try {
    chimeUrl ??= buildChime();
    new Audio(chimeUrl).play().catch(() => undefined);
  } catch {
    // Audio is a nicety; never let it break message handling.
  }
}
