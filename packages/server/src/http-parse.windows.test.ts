import { describe, expect, it, vi } from "vitest";

// Exercise Windows path semantics on Linux without touching files or a remote machine.
vi.mock("node:path", async (importOriginal) => {
  const path = await importOriginal<typeof import("node:path")>();
  return { ...path, join: path.win32.join, resolve: path.win32.resolve, sep: path.win32.sep };
});

import { mediaFilePath } from "./http-parse.js";

describe("media paths on Windows", () => {
  it("accepts files inside the media directory and still rejects traversal", () => {
    expect(mediaFilePath("C:\\BadBot\\data", "photo.png")).toBe("C:\\BadBot\\data\\media\\photo.png");
    expect(() => mediaFilePath("C:\\BadBot\\data", "..\\secrets.json")).toThrow("无效的文件名");
  });
});
