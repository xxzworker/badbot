import { describe, expect, it } from "vitest";
import {
  ftsQueryFromTokens,
  highlightRanges,
  makeSnippet,
  tokenizeForSearch,
} from "./tokenize.js";

describe("tokenizeForSearch", () => {
  it("emits overlapping CJK bigrams and ASCII words", () => {
    expect(tokenizeForSearch("明天下午三点开会")).toEqual([
      "明天",
      "天下",
      "下午",
      "午三",
      "三点",
      "点开",
      "开会",
    ]);
    expect(tokenizeForSearch("下午三点")).toEqual(["下午", "午三", "三点"]);
    expect(tokenizeForSearch("开会")).toEqual(["开会"]);
    expect(tokenizeForSearch("Hello World")).toEqual(["hello", "world"]);
  });

  it("builds an FTS AND query", () => {
    expect(ftsQueryFromTokens(["下午", "三点"])).toBe('"下午" AND "三点"');
  });

  it("keeps other scripts and folds full-width forms", () => {
    expect(tokenizeForSearch("カタカナ の メモ")).toEqual(["カタカナ", "の", "メモ"]);
    expect(tokenizeForSearch("привет из заметки")).toEqual(["привет", "из", "заметки"]);
    expect(tokenizeForSearch("端口 ８０９０")).toEqual(["端口", "8090"]);
    expect(tokenizeForSearch("端口 8090")).toEqual(["端口", "8090"]);
    // punctuation still splits versions and paths, so "1.4.0" stays findable inside "v1.4.0"
    expect(tokenizeForSearch("v1.4.0")).toEqual(["v1", "4", "0"]);
    expect(tokenizeForSearch("/etc/nginx")).toEqual(["etc", "nginx"]);
  });
});

describe("highlightRanges", () => {
  it.each([
    ["😀端口８０９０", "8090", "８０９０"],
    ["前ﬃ后", "ffi", "ﬃ"],
    ["前e\u0301后", "é", "e\u0301"],
    ["İABC", "abc", "ABC"],
    ["😀𠮷野家", "𠮷野", "𠮷野"],
    ["前가后", "가", "가"],
  ])("maps normalized matches back to original offsets: %s", (body, query, expected) => {
    expect(highlightRanges(body, query).map(([start, end]) => body.slice(start, end))).toEqual([expected]);
  });

  it("highlights a direct Chinese substring", () => {
    const body = "明天下午三点开会";
    expect(highlightRanges(body, "下午三点")).toEqual([[2, 6]]);
    expect(highlightRanges(body, "开会")).toEqual([[6, 8]]);
  });

  it("clips a snippet around the match and shifts highlights", () => {
    const body = `${"前".repeat(80)}下午三点${"后".repeat(80)}`;
    const ranges = highlightRanges(body, "下午三点");
    const { snippet, highlights } = makeSnippet(body, ranges, 20);
    expect(snippet.length).toBeLessThanOrEqual(20);
    expect(snippet).toContain("下午三点");
    const first = highlights[0];
    expect(first).toBeDefined();
    if (first === undefined) return;
    expect(snippet.slice(first[0], first[1])).toBe("下午三点");
  });

  it("never cuts a surrogate pair at the snippet edge", () => {
    const body = `${"🎉".repeat(80)}下午三点${"后".repeat(40)}`;
    const ranges = highlightRanges(body, "下午三点");
    const { snippet, highlights } = makeSnippet(body, ranges, 40);
    const units = Array.from(snippet).reduce((total, ch) => total + ch.length, 0);
    expect(snippet.length).toBe(units);
    expect(snippet).toContain("下午三点");
    const first = highlights[0];
    expect(first).toBeDefined();
    if (first === undefined) return;
    expect(snippet.slice(first[0], first[1])).toBe("下午三点");
  });
});
