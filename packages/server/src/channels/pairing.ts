/**
 * One-time pairing code for a channel owner. The owner starts it on the settings page and sends the
 * code to the bot; nothing a stranger sends outside that window is stored.
 * Idea (rewritten, not copied): open-duet ConnectTelegram /link codes, openclaw DM pairing.
 */
import { randomInt } from "node:crypto";
import type { ChannelPairing } from "@pibot/protocol";
import { safeEqual } from "../auth.js";

export const PAIRING_TTL_MS = 10 * 60 * 1000;
export const PAIRING_MAX_MISSES = 5;
/** No 0/O/1/I, so a code read off a screen is typed right. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 6;

/** "/start CODE", "/start@bot CODE" (Telegram deep link) or the bare code, any case and spacing. */
export function pairingAttempt(text: string): string | undefined {
  const body = text.trim().replace(/^\/start(?:@\S+)?/i, "").replace(/\s+/g, "").toUpperCase();
  return body.length === CODE_LENGTH && [...body].every((char) => ALPHABET.includes(char)) ? body : undefined;
}

export class Pairing {
  private current: (ChannelPairing & { misses: number }) | undefined;

  constructor(private readonly now: () => number) {}

  start(): void {
    let code = "";
    for (let index = 0; index < CODE_LENGTH; index += 1) code += ALPHABET[randomInt(ALPHABET.length)];
    this.current = { code, expiresAt: this.now() + PAIRING_TTL_MS, misses: 0 };
  }

  cancel(): void {
    this.current = undefined;
  }

  view(): ChannelPairing | null {
    const current = this.live();
    return current === undefined ? null : { code: current.code, expiresAt: current.expiresAt };
  }

  /**
   * "paired" ends the window. "wrong" counts a miss for a code-shaped message (unless `owner`, whose
   * ordinary messages may look like one); the window closes after PAIRING_MAX_MISSES. "idle" means no
   * window is open, or the text is not an attempt.
   */
  redeem(text: string, owner = false): "paired" | "wrong" | "idle" {
    const current = this.live();
    const attempt = pairingAttempt(text);
    if (current === undefined || attempt === undefined) return "idle";
    if (safeEqual(attempt, current.code)) {
      this.current = undefined;
      return "paired";
    }
    if (owner) return "idle";
    current.misses += 1;
    if (current.misses >= PAIRING_MAX_MISSES) this.current = undefined;
    return "wrong";
  }

  private live(): (ChannelPairing & { misses: number }) | undefined {
    if (this.current !== undefined && this.current.expiresAt <= this.now()) this.current = undefined;
    return this.current;
  }
}
