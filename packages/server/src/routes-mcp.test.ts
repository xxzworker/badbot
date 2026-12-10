import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BROWSER_TOOLS, browserMcpPreset, githubMcpPreset, mcpPresets, upgradeBrowserWhitelist } from "./routes-mcp.js";

describe("browserMcpPreset", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "pibot-browser-preset-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("keeps the browser profile under the data dir instead of an isolated session", () => {
    const { args } = browserMcpPreset(dataDir).input;
    const index = args?.indexOf("--user-data-dir") ?? -1;

    expect(index).toBeGreaterThanOrEqual(0);
    expect(args?.[index + 1]).toBe(join(dataDir, "browser-profile"));
    expect(args).not.toContain("--isolated");
    expect(args).toContain("--headless");
  });

  it("creates the profile directory readable only by the owner", () => {
    browserMcpPreset(dataDir);

    expect(statSync(join(dataDir, "browser-profile")).mode & 0o777).toBe(0o700);
  });

  it("is not trusted, so clicks and typing go through approval", () => {
    expect(browserMcpPreset(dataDir).input.trusted).toBe(false);
  });
});

describe("upgradeBrowserWhitelist", () => {
  const first = [
    "browser_navigate",
    "browser_navigate_back",
    "browser_snapshot",
    "browser_click",
    "browser_type",
    "browser_press_key",
    "browser_select_option",
    "browser_wait_for",
    "browser_take_screenshot",
    "browser_close",
  ];
  const browser = { name: "browser", args: ["-y", "@playwright/mcp@0.0.83", "--headless"] };

  it("gives a browser on the first preset list the newer tools, and never the code runners", () => {
    const [upgraded] = upgradeBrowserWhitelist([{ ...browser, tools: [...first].reverse() }]);
    expect(upgraded?.tools).toEqual([...BROWSER_TOOLS]);
    expect(upgraded?.tools).toEqual(expect.arrayContaining(["browser_find", "browser_fill_form", "browser_tabs"]));
    expect(BROWSER_TOOLS).not.toContain("browser_run_code_unsafe");
    expect(BROWSER_TOOLS).not.toContain("browser_evaluate");
  });

  it("leaves a list the owner edited, an open list and other servers alone", () => {
    const edited = { ...browser, tools: first.filter((tool) => tool !== "browser_type") };
    const open = { ...browser, tools: null };
    const other = { name: "notes", args: ["notes-mcp"], tools: first };
    expect(upgradeBrowserWhitelist([edited, open, other])).toEqual([edited, open, other]);
  });
});

describe("mcpPresets", () => {
  it("includes common servers", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-mcp-presets-"));
    const presets = mcpPresets(dataDir);
    expect(presets.map((preset) => preset.id)).toEqual([
      "browser",
      "github",
      "notion",
      "slack",
      "feishu",
      "sentry",
      "context7",
    ]);
    expect(new Set(presets.map((preset) => preset.id)).size).toBe(presets.length);
    for (const preset of presets) {
      expect(preset.name).toMatch(/[\u3400-\u9fff]/);
      expect(preset.description).toMatch(/[\u3400-\u9fff]/);
      const envKeys = Object.keys(preset.input.env ?? {});
      if (envKeys.length > 0) {
        expect(preset.setupHint).toMatch(/[\u3400-\u9fff]/);
      }
      expect(JSON.stringify([preset.input.args ?? [], preset.input.url ?? ""])).not.toMatch(/token|secret|api[_-]?key|xox[bcdep]-|sntry/i);
    }
    // Hosted: the token goes in a header, never in the url.
    expect(githubMcpPreset().input).toMatchObject({ url: "https://api.githubcopilot.com/mcp/", env: { Authorization: "" }, trusted: false });
    expect(presets.find((preset) => preset.id === "notion")?.input.trusted).toBe(false);
    expect(presets.find((preset) => preset.id === "feishu")?.input.trusted).toBe(false);
    expect(presets.find((preset) => preset.id === "context7")?.input.trusted).toBe(true);
    rmSync(dataDir, { recursive: true, force: true });
  });
});
