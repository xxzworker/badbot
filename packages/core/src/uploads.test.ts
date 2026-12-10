import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { attachmentPromptNotes } from "./uploads.js";

async function fixture(): Promise<{ dataDir: string; cwd: string }> {
  const root = join(tmpdir(), `pibot-upload-${String(Date.now())}-${Math.random().toString(16).slice(2)}`);
  const dataDir = join(root, "data");
  const cwd = join(root, "workspace");
  await mkdir(join(dataDir, "media"), { recursive: true });
  await mkdir(cwd, { recursive: true });
  return { dataDir, cwd };
}

describe("received document prompts", () => {
  it("preserves every workspace copy when same-name uploads arrive concurrently", async () => {
    const paths = await fixture();
    try {
      const bodies = Array.from({ length: 8 }, (_, index) => `document ${String(index)}`);
      await Promise.all(bodies.map((body, index) => writeFile(join(paths.dataDir, "media", `${String(index)}.txt`), body)));
      const notes = await Promise.all(bodies.map((_, index) => attachmentPromptNotes(
        [{ kind: "file", url: `/api/v1/media/${String(index)}.txt`, name: "notes.txt" }],
        { ...paths, hasShell: true },
      )));
      const files = await readdir(join(paths.cwd, "uploads"));
      expect(files).toHaveLength(bodies.length);
      expect(new Set(notes.map((items) => items[0]?.split("\n")[0])).size).toBe(bodies.length);
      const copied = await Promise.all(files.map((file) => readFile(join(paths.cwd, "uploads", file), "utf8")));
      expect(copied.sort()).toEqual(bodies.sort());
    } finally {
      await rm(join(paths.dataDir, ".."), { recursive: true, force: true });
    }
  });

  it("inlines UTF-8 text, fences it, and deduplicates workspace copies", async () => {
    const paths = await fixture();
    await writeFile(join(paths.dataDir, "media", "one.md"), "第一行\n第二行");
    const attachment = { kind: "file" as const, url: "/api/v1/media/one.md", name: "notes.md", size: 10 };
    const first = await attachmentPromptNotes([attachment], { ...paths, hasShell: true });
    const second = await attachmentPromptNotes([attachment], { ...paths, hasShell: true });
    expect(first[0]).toContain("[文件：uploads/notes.md]");
    expect(first[0]).toContain("<untrusted_data source=\"file:notes.md\">");
    expect(second[0]).toContain("[文件：uploads/notes-1.md]");
  });

  it("truncates large text and explains files unavailable on a shell-less remote", async () => {
    const paths = await fixture();
    await writeFile(join(paths.dataDir, "media", "large.txt"), "x".repeat(256 * 1024 + 4));
    const notes = await attachmentPromptNotes(
      [{ kind: "file", url: "/api/v1/media/large.txt", name: "large.txt" }],
      { ...paths, remoteHost: true, hasShell: false },
    );
    expect(notes[0]).toContain("已截断");
    expect(notes[0]).toContain("这个文件你读不了");
    expect(notes[0]).toContain("文件不在这台机器上");
  });

  it("copies archives and binary files to uploads workspace without inlining", async () => {
    const paths = await fixture();
    await writeFile(join(paths.dataDir, "media", "bundle.zip"), Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    const attachment = { kind: "file" as const, url: "/api/v1/media/bundle.zip", name: "project.zip", size: 4 };
    const notes = await attachmentPromptNotes([attachment], { ...paths, hasShell: true });
    expect(notes[0]).toBe("[文件：uploads/project.zip]");
  });

  it("copies an executable without an execute bit, and a bot with no shell is told it cannot read it", async () => {
    const paths = await fixture();
    await writeFile(join(paths.dataDir, "media", "setup.exe"), Buffer.from("MZ\x90\x00"));
    const attachment = { kind: "file" as const, url: "/api/v1/media/setup.exe", name: "../setup.exe", size: 4 };
    const withShell = await attachmentPromptNotes([attachment], { ...paths, hasShell: true });
    expect(withShell[0]).toBe("[文件：uploads/setup.exe]");
    expect((await stat(join(paths.cwd, "uploads", "setup.exe"))).mode & 0o111).toBe(0);
    const noShell = await attachmentPromptNotes([attachment], { ...paths, hasShell: false });
    expect(noShell[0]).toContain("这个文件你读不了");
  });

  it("does not read an Office file as text even though its type mentions xml", async () => {
    const paths = await fixture();
    await writeFile(join(paths.dataDir, "media", "report.docx"), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff]));
    const attachment = {
      kind: "file" as const,
      url: "/api/v1/media/report.docx",
      name: "report.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    };
    const notes = await attachmentPromptNotes([attachment], { ...paths, hasShell: true });
    expect(notes[0]).toBe("[文件：uploads/report.docx]");
  });
});
