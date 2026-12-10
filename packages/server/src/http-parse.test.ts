import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dataInfo } from "./http-parse.js";

vi.mock("node:fs", async (importOriginal) => ({ ...await importOriginal<typeof import("node:fs")>() }));

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("storage size scan", () => {
  it("follows the configured data root when it is itself a symlink", () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-storage-root-"));
    dirs.push(dir);
    const target = join(dir, "target");
    mkdirSync(target);
    writeFileSync(join(target, "note.txt"), "hello");
    const link = join(dir, "data");
    symlinkSync(target, link);
    expect(dataInfo(link, link).sizeBytes).toBe(5);
  });

  it.each([".", "missing-target"])("handles a symlink to %s without following it", (target) => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-storage-links-"));
    dirs.push(dir);
    writeFileSync(join(dir, "note.txt"), "hello");
    symlinkSync(target, join(dir, "link"));
    const info = dataInfo(dir, dir);
    expect(info.sizeBytes).toBeGreaterThanOrEqual(5);
    expect(info.sizeBytes).toBeLessThan(100);
    expect(info.sessionFiles).toBe(0);
  });

  it("skips the workspace directory when it lives inside dataDir", () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-storage-workspace-"));
    dirs.push(dir);
    mkdirSync(join(dir, "workspace"));
    writeFileSync(join(dir, "workspace", "big.bin"), Buffer.alloc(1000));
    writeFileSync(join(dir, "note.txt"), "hello");
    expect(dataInfo(dir, join(dir, "workspace")).sizeBytes).toBe(5);
  });

  it("skips entries whose lstatSync throws ENOENT mid-walk", () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-storage-enoent-"));
    dirs.push(dir);
    writeFileSync(join(dir, "keep.txt"), "hello");
    const vanished = join(dir, "vanished.txt");
    writeFileSync(vanished, "gone");
    const vanishedReal = realpathSync(vanished);
    const realLstat = fs.lstatSync;
    const lstatSpy = vi.spyOn(fs, "lstatSync").mockImplementation((path) => {
      if (String(path) === vanishedReal) {
        throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
      }
      return realLstat(path);
    });
    try {
      expect(dataInfo(dir, join(dir, "workspace")).sizeBytes).toBe(5);
      expect(lstatSpy).toHaveBeenCalledWith(vanishedReal);
    } finally {
      lstatSpy.mockRestore();
    }
  });
});
