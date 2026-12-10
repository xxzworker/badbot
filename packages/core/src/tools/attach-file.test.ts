import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { attachmentsFromToolResult } from "../events.js";
import { createAttachFileTool } from "./attach-file.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(maxBytes?: number) {
  const root = mkdtempSync(join(tmpdir(), "pibot-attach-"));
  dirs.push(root);
  const cwd = join(root, "workspace");
  const mediaDir = join(root, "media");
  mkdirSync(cwd, { recursive: true });
  const tool = createAttachFileTool({
    cwd,
    mediaDir,
    mediaUrl: (fileName) => `/api/v1/media/${fileName}`,
    newId: () => "fixed",
    ...(maxBytes !== undefined ? { maxBytes } : {}),
  });
  const run = (params: { path: string; name?: string }) =>
    tool.execute("call-1", params, undefined, undefined, undefined as never);
  return { root, cwd, mediaDir, run };
}

describe("attach_file", () => {
  it("copies a workspace video into media and returns a video attachment", async () => {
    const { cwd, mediaDir, run } = setup();
    mkdirSync(join(cwd, "out"));
    writeFileSync(join(cwd, "out", "Demo.MP4"), Buffer.alloc(2048, 1));
    const result = await run({ path: "out/Demo.MP4" });
    expect(attachmentsFromToolResult(result)[0]).toEqual({
      kind: "video",
      url: "/api/v1/media/fixed.mp4",
      name: "Demo.MP4",
      mimeType: "video/mp4",
      size: 2048,
    });
    expect(readFileSync(join(mediaDir, "fixed.mp4")).length).toBe(2048);
    expect(result.content[0]).toEqual({ type: "text", text: "已附上 Demo.MP4（2.0 KB）" });
  });

  it("treats unknown and active types as plain files and keeps a custom display name", async () => {
    const { cwd, run } = setup();
    writeFileSync(join(cwd, "chart.svg"), "<svg/>");
    const result = await run({ path: join(cwd, "chart.svg"), name: "../图表.svg" });
    expect(attachmentsFromToolResult(result)[0]).toMatchObject({
      kind: "file",
      name: "图表.svg",
      mimeType: "application/octet-stream",
    });
  });

  it("refuses files outside the workspace, including through a symlink", async () => {
    const { root, cwd, run } = setup();
    writeFileSync(join(root, "secret.txt"), "nope");
    symlinkSync(join(root, "secret.txt"), join(cwd, "link.txt"));
    await expect(run({ path: "../secret.txt" })).rejects.toThrow("只能附上工作区内的文件");
    await expect(run({ path: "link.txt" })).rejects.toThrow("只能附上工作区内的文件");
    await expect(run({ path: "." })).rejects.toThrow("只能附上工作区内的文件");
  });

  it("rejects missing files, directories and files over the limit", async () => {
    const { cwd, run } = setup(10);
    mkdirSync(join(cwd, "dir"));
    writeFileSync(join(cwd, "big.pdf"), Buffer.alloc(11));
    await expect(run({ path: "nope.pdf" })).rejects.toThrow("找不到文件");
    await expect(run({ path: "dir" })).rejects.toThrow("不是文件");
    await expect(run({ path: "big.pdf" })).rejects.toThrow("文件太大");
  });
});
