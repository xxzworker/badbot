import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cutOutput, OUTPUT_CUT_MAX_CHARS, spillOutput, SPILLED_OUTPUT_MAX_AGE_MS, sweepSpilledOutputs } from "./output-cut.js";
import { bashDescription, createShellToolDefinitions } from "./shell-tools.js";

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

interface ToolDef {
  name: string;
  execute: (toolCallId: string, params: Record<string, unknown>) => Promise<ToolResult>;
}

function textOf(result: ToolResult): string {
  return result.content.map((part) => part.text ?? "").join("\n");
}

function spilledPath(text: string): string {
  const path = /全文在 (\S+?)。/u.exec(text)?.[1];
  if (path === undefined) throw new Error(`no spilled path in: ${text.slice(0, 200)}`);
  return path;
}

/** A vitest-like run: 120 suites, one failing in the middle, the summary at the end. */
function testLog(): { log: string; failLine: number } {
  const lines: string[] = [" RUN  v3.2.7 /repo/packages/core", ""];
  let failLine = 0;
  for (let index = 0; index < 120; index += 1) {
    if (index === 60) {
      lines.push(" × src/billing/invoice.test.ts > rounds the total to cents 12ms");
      failLine = lines.length;
      lines.push("   → expected 10.004 to be 10");
    }
    lines.push(` ✓ src/module-${String(index)}/feature.test.ts (${String(index % 9 + 3)} tests) ${String(index * 7 % 300)}ms`);
    for (let step = 0; step < 4; step += 1) lines.push(`   stdout | setup ${String(index)}.${String(step)} ready`);
  }
  lines.push("", " Test Files  1 failed | 119 passed (120)", "      Tests  1 failed | 841 passed (842)");
  return { log: lines.join("\n"), failLine };
}

describe("cutOutput", () => {
  it("leaves a normal output alone", () => {
    const small = Array.from({ length: 200 }, (_, index) => `line ${String(index)}`).join("\n");
    expect(small.length).toBeLessThanOrEqual(OUTPUT_CUT_MAX_CHARS);
    expect(cutOutput(small)).toBe(small);
  });

  it("keeps a failure from the middle of a long test log, with its line number", () => {
    const { log, failLine } = testLog();
    const text = cutOutput(log);
    expect(text.length).toBeLessThanOrEqual(OUTPUT_CUT_MAX_CHARS);
    expect(text).toContain(`${String(failLine)}: × src/billing/invoice.test.ts > rounds the total to cents`);
    expect(text).toContain("Tests  1 failed | 841 passed");
    const path = spilledPath(text);
    expect(readFileSync(path, "utf8")).toBe(log);
    // The number in the cut is the one grep gives on the full file.
    const grep = execFileSync("grep", ["-n", "rounds the total", path], { encoding: "utf8" });
    expect(grep.startsWith(`${String(failLine)}:`)).toBe(true);
    rmSync(path, { force: true });
  });

  it("cuts a few very long lines by characters", () => {
    const text = cutOutput(`${"a".repeat(30_000)}\n${"b".repeat(30_000)}`);
    expect(text.length).toBeLessThan(2_000);
    expect(text).toContain("部分行过长被截短");
    rmSync(spilledPath(text), { force: true });
  });
});

describe("bash description", () => {
  it("no longer promises pi's tail-only cut", () => {
    const tools = createShellToolDefinitions({ botId: "qa", cwd: tmpdir() }) as unknown as Array<{ name: string; description: string }>;
    const description = tools.find((tool) => tool.name === "bash")?.description ?? "";
    expect(description).not.toContain("last 2000 lines");
    expect(description).toContain("lines naming a failure");
    expect(bashDescription("unrelated")).toBe("unrelated");
  });
});

describe("bash output in the turn", () => {
  let workspace: string;
  let bash: ToolDef;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "pibot-cut-"));
    const found = (createShellToolDefinitions({ botId: "qa", cwd: workspace }) as unknown as ToolDef[]).find(
      (tool) => tool.name === "bash",
    );
    if (found === undefined) throw new Error("bash tool missing");
    bash = found;
  });

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
  });

  it("keeps lines 1-40 and the last 60 of 3000, with the full output on disk", async () => {
    const text = textOf(await bash.execute("seq", { command: "seq 1 3000" }));
    const lines = text.split("\n");
    expect(lines.slice(0, 40)).toEqual(Array.from({ length: 40 }, (_, index) => String(index + 1)));
    expect(lines.slice(-60)).toEqual(Array.from({ length: 60 }, (_, index) => String(2941 + index)));
    expect(text).toContain("省略了第 41～2940 行（共 3000 行");
    expect(text).not.toContain("\n41\n");
    expect(text.length).toBeLessThanOrEqual(OUTPUT_CUT_MAX_CHARS);
    const full = readFileSync(spilledPath(text), "utf8").trimEnd().split("\n");
    expect(full).toHaveLength(3000);
    expect(full[1499]).toBe("1500");
  });

  it("spills an output pi kept whole, and keeps the exit status of a failed command", async () => {
    // 1200 lines of 20 chars: under pi's 2000 lines / 50KB, over the cut.
    const result = await bash.execute("long", {
      command: `for i in $(seq 1 1200); do printf 'row %015d\\n' "$i"; done; echo "FAIL row 600 broke" >&2; exit 3`,
    });
    const text = textOf(result);
    expect(result.isError).toBe(true);
    expect(text.length).toBeLessThanOrEqual(OUTPUT_CUT_MAX_CHARS);
    expect(text.endsWith("Command exited with code 3")).toBe(true);
    const full = readFileSync(spilledPath(text), "utf8");
    expect(full.split("\n").filter((line) => line.startsWith("row "))).toHaveLength(1200);
    expect(full).toContain("FAIL row 600 broke");
  });

  it("finds the failing line again with grep on the spilled file", async () => {
    const { log, failLine } = testLog();
    writeFileSync(join(workspace, "run.log"), log);
    const text = textOf(await bash.execute("log", { command: "cat run.log" }));
    expect(text).toContain(`${String(failLine)}: × src/billing/invoice.test.ts`);
    const grep = textOf(await bash.execute("grep", { command: `grep -n "rounds the total" ${spilledPath(text)}` }));
    expect(grep.startsWith(`${String(failLine)}:`)).toBe(true);
  });

  it("returns a small output exactly as pi gives it", async () => {
    const result = await bash.execute("small", { command: "printf 'a\\nb\\nc\\n'" });
    expect(textOf(result)).toBe("a\nb\nc\n");
    expect(result.isError).toBeUndefined();
  });
});

describe("sweepSpilledOutputs", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pibot-sweep-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("deletes week-old shell and ssh outputs and keeps recent ones and other files", async () => {
    const now = Date.now();
    const old = new Date(now - SPILLED_OUTPUT_MAX_AGE_MS - 60_000);
    const names = {
      piBash: "pi-bash-0123456789abcdef.log",
      ours: "pibot-out-89abcdef01234567.log",
      ssh: "pibot-ssh-fedcba9876543210.log",
      fresh: "pibot-out-aaaaaaaaaaaaaaaa.log",
      unrelated: "notes-0123456789abcdef.log",
      piImage: "pi-image-0123456789abcdef.png",
    };
    for (const name of Object.values(names)) writeFileSync(join(dir, name), "x");
    for (const name of [names.piBash, names.ours, names.ssh, names.unrelated, names.piImage]) utimesSync(join(dir, name), old, old);
    mkdirSync(join(dir, "pibot-out-bbbbbbbbbbbbbbbb.log"));
    utimesSync(join(dir, "pibot-out-bbbbbbbbbbbbbbbb.log"), old, old);

    expect(await sweepSpilledOutputs(now, SPILLED_OUTPUT_MAX_AGE_MS, dir)).toBe(3);
    expect(readdirSync(dir).sort()).toEqual(
      [names.fresh, names.unrelated, names.piImage, "pibot-out-bbbbbbbbbbbbbbbb.log"].sort(),
    );
  });

  it("names its own spills so the sweep finds them", () => {
    const path = spillOutput("x");
    if (path === undefined) throw new Error("spill failed");
    expect(/^pibot-out-[0-9a-f]{16}\.log$/.test(basename(path))).toBe(true);
    rmSync(path, { force: true });
  });

  it("returns 0 for a missing directory", async () => {
    expect(await sweepSpilledOutputs(Date.now(), 0, join(dir, "missing"))).toBe(0);
  });
});
