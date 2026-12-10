import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { FileSecretsStore } from "./secrets.js";

vi.mock("node:fs", async (importOriginal) => ({ ...await importOriginal<typeof import("node:fs")>() }));

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function store(): { secrets: FileSecretsStore; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "pibot-secrets-"));
  dirs.push(dir);
  const file = join(dir, "secrets.json");
  return { secrets: new FileSecretsStore(file, {}), file };
}

describe("FileSecretsStore", () => {
  it("preserves the previous secrets document when a write fails partway through", () => {
    const { secrets, file } = store();
    secrets.setApiKey("deepseek", "original-key");
    const previous = readFileSync(file, "utf8");
    const originalWrite = fs.writeFileSync;
    const write = vi.spyOn(fs, "writeFileSync").mockImplementation((path, _data, options) => {
      originalWrite(path, "{", options);
      throw new Error("disk full");
    });
    try {
      expect(() => secrets.setApiKey("openai", "replacement-key")).toThrow("disk full");
      expect(readFileSync(file, "utf8")).toBe(previous);
    } finally {
      write.mockRestore();
    }
  });

  it("keeps provider keys, VAPID, Telegram and MCP env side by side", () => {
    const { secrets, file } = store();
    secrets.setApiKey("deepseek", "test-key-1234");
    const vapid = secrets.ensureVapid();
    secrets.setTelegramToken("123:abc");
    secrets.setMcpEnv("github", { GITHUB_TOKEN: "test-github-token" });
    secrets.setApiKey("openai", "test-openai-9999");

    const reopened = new FileSecretsStore(file, {});
    expect(reopened.getApiKey("deepseek")).toBe("test-key-1234");
    expect(reopened.getApiKey("openai")).toBe("test-openai-9999");
    expect(reopened.ensureVapid()).toEqual(vapid);
    expect(reopened.getTelegramToken()).toBe("123:abc");
    expect(reopened.getMcpEnv("github")).toEqual({ GITHUB_TOKEN: "test-github-token" });
    expect(statSync(file).mode & 0o777).toBe(0o600);

    reopened.setTelegramToken(null);
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    expect(raw["telegram"]).toBeUndefined();
    expect(raw["vapid"]).toEqual(vapid);
    expect(raw["mcp"]).toEqual({ github: { GITHUB_TOKEN: "test-github-token" } });
  });

  it("stores and reads custom and provider secrets with getSecret/setSecret", () => {
    const { secrets, file } = store();
    secrets.setSecret("GITHUB_TOKEN", "test-github-secret-token");
    secrets.setSecret("OPENAI_API_KEY", "test-openai-via-env-name");
    secrets.setSecret("anthropic", "test-anthropic-provider-id");

    expect(secrets.getSecret("GITHUB_TOKEN")).toBe("test-github-secret-token");
    expect(secrets.getSecret("OPENAI_API_KEY")).toBe("test-openai-via-env-name");
    expect(secrets.getSecret("openai")).toBe("test-openai-via-env-name");
    expect(secrets.getSecret("anthropic")).toBe("test-anthropic-provider-id");
    expect(secrets.getSecret("ANTHROPIC_API_KEY")).toBe("test-anthropic-provider-id");
    expect(secrets.getSecret("UNKNOWN_KEY")).toBeUndefined();

    // Verify file mode remains 0o600
    expect(statSync(file).mode & 0o777).toBe(0o600);

    // Deletion
    secrets.setSecret("GITHUB_TOKEN", null);
    expect(secrets.getSecret("GITHUB_TOKEN")).toBeUndefined();
  });

  it("serves fill secrets with their site, never provider keys", () => {
    const { secrets } = store();
    secrets.setSecret("GH_PW", "pw-1", "github.com");
    secrets.setSecret("OPENAI_API_KEY", "test-openai", "openai.com");
    expect(secrets.getSiteSecret("GH_PW")).toEqual({ value: "pw-1", site: "github.com" });
    expect(secrets.getSiteSecret("OPENAI_API_KEY")).toBeUndefined();
    expect(secrets.getSiteSecret("openai")).toBeUndefined();

    secrets.setSecret("GH_PW", "pw-2");
    expect(secrets.getSiteSecret("GH_PW")).toEqual({ value: "pw-2", site: undefined });
    secrets.setSecret("GH_PW", null);
    expect(secrets.getSiteSecret("GH_PW")).toBeUndefined();
  });

  it("lists and forgets request_secret values without touching provider keys", () => {
    const { secrets } = store();
    secrets.setSecret("GH_PW", "pw-1", "github.com");
    secrets.setSecret("NPM_TOKEN", "npm-1");
    secrets.setSecret("OPENAI_API_KEY", "test-openai");
    expect(secrets.listSiteSecrets()).toEqual([{ name: "GH_PW", site: "github.com" }, { name: "NPM_TOKEN" }]);

    expect(secrets.forgetSiteSecret("GH_PW")).toBe(true);
    expect(secrets.getSiteSecret("GH_PW")).toBeUndefined();
    expect(secrets.listSiteSecrets()).toEqual([{ name: "NPM_TOKEN" }]);
    expect(secrets.forgetSiteSecret("OPENAI_API_KEY")).toBe(false);
    expect(secrets.forgetSiteSecret("GH_PW")).toBe(false);
    expect(secrets.getApiKey("openai")).toBe("test-openai");
  });

  it("moves truncated secrets.json into backups/ before writing VAPID and only once across writes", () => {
    const { secrets, file } = store();
    const corrupt = '{"deepseek":{"apiKey":"k"';
    writeFileSync(file, corrupt, "utf8");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const vapid = secrets.ensureVapid();
      const dir = dirname(file);
      expect(readdirSync(dir).sort()).toEqual(["backups", "secrets.json"]);
      const backups = readdirSync(join(dir, "backups"));
      expect(backups).toHaveLength(1);
      const aside = backups[0] ?? "";
      expect(aside).toMatch(/^secrets\.json\.corrupt-\d+$/);
      expect(readFileSync(join(dir, "backups", aside), "utf8")).toBe(corrupt);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ vapid });
      expect(errorSpy).toHaveBeenCalledTimes(1);

      secrets.setApiKey("deepseek", "new-key");
      expect(readdirSync(join(dir, "backups"))).toEqual([aside]);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(secrets.getApiKey("deepseek")).toBe("new-key");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("moves non-object secrets.json into backups/ before writing", () => {
    const { secrets, file } = store();
    writeFileSync(file, "[]", "utf8");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const vapid = secrets.ensureVapid();
      const dir = dirname(file);
      expect(readdirSync(dir).sort()).toEqual(["backups", "secrets.json"]);
      const backups = readdirSync(join(dir, "backups"));
      expect(backups).toHaveLength(1);
      const aside = backups[0] ?? "";
      expect(aside).toMatch(/^secrets\.json\.corrupt-\d+$/);
      expect(readFileSync(join(dir, "backups", aside), "utf8")).toBe("[]");
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ vapid });
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("flushes the temporary file with fsyncSync before renaming it over secrets.json", () => {
    const { secrets } = store();
    const fsyncSpy = vi.spyOn(fs, "fsyncSync");
    const renameSpy = vi.spyOn(fs, "renameSync");
    try {
      secrets.setApiKey("deepseek", "test-key");
      expect(fsyncSpy).toHaveBeenCalledTimes(1);
      expect(renameSpy).toHaveBeenCalledTimes(1);
      expect(fsyncSpy.mock.invocationCallOrder[0]).toBeLessThan(renameSpy.mock.invocationCallOrder[0] ?? -1);
    } finally {
      fsyncSpy.mockRestore();
      renameSpy.mockRestore();
    }
  });
});
