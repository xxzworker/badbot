import { describe, expect, it } from "vitest";
import { bubbleGroupOf, shouldHideUserMeta } from "./bubbleGroups.js";

describe("bubbleGroupOf", () => {
  it("names the four positions of a run", () => {
    expect(bubbleGroupOf(false, false)).toBe("single");
    expect(bubbleGroupOf(false, true)).toBe("first");
    expect(bubbleGroupOf(true, true)).toBe("middle");
    expect(bubbleGroupOf(true, false)).toBe("last");
  });
});

describe("shouldHideUserMeta", () => {
  it("shows meta on the last or single user message", () => {
    expect(shouldHideUserMeta(false, undefined, undefined)).toBe(false);
    expect(shouldHideUserMeta(false, "queued", undefined)).toBe(false);
    expect(shouldHideUserMeta(false, "delivered", undefined)).toBe(false);
  });

  it("hides meta on non-last delivered/normal user messages", () => {
    expect(shouldHideUserMeta(true, undefined, undefined)).toBe(true);
    expect(shouldHideUserMeta(true, "delivered", "queued")).toBe(true);
  });

  it("hides meta on a queued message only when the next message in the run is also queued", () => {
    expect(shouldHideUserMeta(true, "queued", "queued")).toBe(true);
    expect(shouldHideUserMeta(true, "queued", "delivered")).toBe(false);
    expect(shouldHideUserMeta(true, "queued", undefined)).toBe(false);
    expect(shouldHideUserMeta(true, "queued", "failed")).toBe(false);
  });

  it("never hides meta on failed or sending messages", () => {
    expect(shouldHideUserMeta(true, "failed", "queued")).toBe(false);
    expect(shouldHideUserMeta(true, "failed", "failed")).toBe(false);
    expect(shouldHideUserMeta(true, "sending", "queued")).toBe(false);
  });
});
