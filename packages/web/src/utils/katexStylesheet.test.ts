import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");

describe("katex stylesheet", () => {
  it("is not on the first screen", () => {
    expect(read("../index.css")).not.toContain("katex");
  });

  it("loads together with the lazy katex chunk", () => {
    expect(read("./markdown.ts")).toMatch(/Promise\.all\(\[import\("katex"\), import\("katex\/dist\/katex\.min\.css"\)\]\)/);
  });
});
