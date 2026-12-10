import { describe, expect, it } from "vitest";
import { splitChannelText } from "./split-text.js";

describe("splitChannelText", () => {
  it("never cuts an emoji in half on a hard cut", () => {
    // 9 units: "a" then four 2-unit emoji. A cut at 4 would land inside the second emoji.
    const text = `a${"😀".repeat(4)}`;
    const chunks = splitChannelText(text, 4);
    expect(chunks.join("")).toBe(text);
    expect(chunks.every((chunk) => chunk.length <= 4)).toBe(true);
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(chunks.some((chunk) => loneSurrogate.test(chunk))).toBe(false);
  });

  it("prefers paragraph, then line boundaries", () => {
    expect(splitChannelText("aa\n\nbb", 4)).toEqual(["aa", "bb"]);
    expect(splitChannelText("aa\nbb\ncc", 5)).toEqual(["aa\nbb", "cc"]);
    expect(splitChannelText("abcdefgh", 3)).toEqual(["abc", "def", "gh"]);
  });
});
