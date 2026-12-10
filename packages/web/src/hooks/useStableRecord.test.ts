import { describe, expect, it } from "vitest";
import { keepStableRecord } from "./useStableRecord.js";

describe("keepStableRecord", () => {
  it("keeps the previous record while every value is the same", () => {
    const previous = { "bot:a": "草稿", "bot:b": "" };
    expect(keepStableRecord(previous, { "bot:a": "草稿", "bot:b": "" })).toBe(previous);
  });

  it("takes the new record when a value, a key or the size changes", () => {
    const previous = { "bot:a": 1, "bot:b": 0 };
    for (const next of [{ "bot:a": 2, "bot:b": 0 }, { "bot:a": 1, "bot:c": 0 }, { "bot:a": 1 }]) {
      expect(keepStableRecord(previous, next)).toBe(next);
    }
  });

  it("compares values with the given test", () => {
    const previous = { "bot:a": { text: "好", time: 1 } };
    const sameText = (a: { text: string }, b: { text: string }): boolean => a.text === b.text;
    expect(keepStableRecord(previous, { "bot:a": { text: "好", time: 1 } }, sameText)).toBe(previous);
  });
});
