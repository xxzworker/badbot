import { describe, expect, it } from "vitest";
import { base32Decode, base32Encode, checkTotp, totpCode } from "./totp.js";

const RFC_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

describe("TOTP", () => {
  it("matches RFC 6238 SHA-1 vectors", () => {
    expect(totpCode(RFC_SECRET, Math.floor(59 / 30))).toBe("287082");
    expect(totpCode(RFC_SECRET, Math.floor(1111111109 / 30))).toBe("081804");
    expect(totpCode(RFC_SECRET, Math.floor(2000000000 / 30))).toBe("279037");
    expect(totpCode(RFC_SECRET, Math.floor(20000000000 / 30))).toBe("353130");
  });

  it("round-trips base32 without padding", () => {
    const bytes = Buffer.from("12345678901234567890", "ascii");
    expect(base32Decode(base32Encode(bytes))).toEqual(bytes);
  });

  it("accepts one adjacent step, rejects two steps and replays", () => {
    const now = 100 * 30 * 1000;
    const adjacent = totpCode(RFC_SECRET, 99);
    expect(checkTotp(RFC_SECRET, adjacent, now).ok).toBe(true);
    expect(checkTotp(RFC_SECRET, totpCode(RFC_SECRET, 102), now).ok).toBe(false);
    expect(checkTotp(RFC_SECRET, totpCode(RFC_SECRET, 100), now, 100).ok).toBe(false);
    expect(checkTotp(RFC_SECRET, totpCode(RFC_SECRET, 99), now, 99).ok).toBe(false);
  });
});

