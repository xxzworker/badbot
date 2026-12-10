import { describe, expect, it, vi } from "vitest";
import { readServerVersion, shouldPromptServerReload } from "./serverVersion.js";

function respond(body: unknown, ok = true): typeof fetch {
  return vi.fn(async () => ({ ok, json: async () => body }) as unknown as Response) as unknown as typeof fetch;
}

describe("readServerVersion", () => {
  it("reads the version the server reports", async () => {
    const fetchImpl = respond({ ok: true, version: "a1b2c3d · 2026-11-08" });
    await expect(readServerVersion(fetchImpl)).resolves.toBe("a1b2c3d · 2026-11-08");
    expect(fetchImpl).toHaveBeenCalledWith("/healthz", { cache: "no-store" });
  });

  it("returns undefined when the build is unknown", async () => {
    await expect(readServerVersion(respond({ ok: true }))).resolves.toBeUndefined();
    await expect(readServerVersion(respond({ ok: true, version: "" }))).resolves.toBeUndefined();
    await expect(readServerVersion(respond({ ok: true, version: 42 }))).resolves.toBeUndefined();
  });

  it("returns undefined for a failed or unreachable request", async () => {
    await expect(readServerVersion(respond({ ok: true, version: "x" }, false))).resolves.toBeUndefined();
    const offline = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    await expect(readServerVersion(offline)).resolves.toBeUndefined();
  });
});

describe("shouldPromptServerReload", () => {
  it("prompts when the running build moved on", () => {
    expect(shouldPromptServerReload("abc", "def")).toBe(true);
  });

  it("stays quiet on the same build, a first connect, or an unknown version", () => {
    expect(shouldPromptServerReload("abc", "abc")).toBe(false);
    expect(shouldPromptServerReload(undefined, "abc")).toBe(false);
    expect(shouldPromptServerReload("abc", undefined)).toBe(false);
    expect(shouldPromptServerReload(undefined, undefined)).toBe(false);
  });
});
