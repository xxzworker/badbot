import { describe, expect, it } from "vitest";
import {
  LOCAL_LOGIN_TTL_MS,
  LocalLoginToken,
  hashPassword,
  originAllowed,
  readCookie,
  setupAllowedHere,
  verifyPassword,
} from "./auth.js";

describe("local login token", () => {
  it("is one-time and does not distinguish wrong tokens", () => {
    const token = new LocalLoginToken(100);
    expect(token.token.length).toBeGreaterThanOrEqual(43);
    expect(token.consume("wrong", 101)).toBe(false);
    expect(token.consume(token.token, 102)).toBe(true);
    expect(token.consume(token.token, 103)).toBe(false);
  });

  it("expires after ten minutes", () => {
    const token = new LocalLoginToken(100);
    expect(token.consume(token.token, 100 + LOCAL_LOGIN_TTL_MS)).toBe(false);
  });

  it("verifies a generated password hash and rejects wrong or malformed hashes", async () => {
    // Protects login from accepting malformed stored records or a wrong password.
    const stored = await hashPassword("correct horse battery staple");
    await expect(verifyPassword("correct horse battery staple", stored)).resolves.toBe(true);
    await expect(verifyPassword("wrong password", stored)).resolves.toBe(false);
    await expect(verifyPassword("anything", "not-a-scrypt-record")).resolves.toBe(false);
    await expect(verifyPassword("anything", "scrypt$1$1$1$$00")).resolves.toBe(false);
  });

  it("accepts same-origin requests but rejects loopback port and host mismatches", () => {
    // Protects cookie-authenticated local sessions from riding another local web server.
    expect(originAllowed("http://127.0.0.1:8787", "127.0.0.1:8787")).toBe(true);
    expect(originAllowed("http://127.0.0.1:3000", "127.0.0.1:8787")).toBe(false);
    expect(originAllowed("https://evil.example", "127.0.0.1:8787")).toBe(false);
    expect(originAllowed("https://example.com", "example.com")).toBe(true);
  });

  it("reads encoded cookies and falls back to raw values when decoding fails", () => {
    // Protects session lookup from cookie whitespace, encoding, and malformed input edge cases.
    expect(readCookie("other=x; sid=hello%20world", "sid")).toBe("hello world");
    expect(readCookie("sid=%E0%A4%A", "sid")).toBe("%E0%A4%A");
    expect(readCookie("sid", "sid")).toBeUndefined();
    expect(readCookie(undefined, "sid")).toBeUndefined();
  });

  it("requires a loopback host and refuses proxy headers during local setup", () => {
    // Protects the password-bootstrap endpoint from DNS rebinding and proxy spoofing.
    expect(setupAllowedHere({ ip: "127.0.0.1", headers: { host: "127.0.0.1:8787" } })).toBe(true);
    expect(setupAllowedHere({ ip: "10.0.0.2", headers: { host: "127.0.0.1:8787" } })).toBe(false);
    expect(setupAllowedHere({ ip: "127.0.0.1", headers: { host: "127.0.0.1:8787", forwarded: "for=10.0.0.2" } })).toBe(false);
    expect(setupAllowedHere({ ip: "127.0.0.1", headers: { host: "evil.example" } })).toBe(false);
  });
});
