import { describe, expect, it } from "vitest";
import { deriveBotId } from "./botSlug.js";

describe("deriveBotId", () => {
  it("converts simple English names to lowercase kebab-case", () => {
    expect(deriveBotId("Reviewer", [])).toBe("reviewer");
    expect(deriveBotId("Code Helper Bot", [])).toBe("code-helper-bot");
    expect(deriveBotId("bot_v2.0", [])).toBe("bot-v2-0");
  });

  it("handles leading/trailing symbols and repeated dashes", () => {
    expect(deriveBotId("---hello---world---", [])).toBe("hello-world");
    expect(deriveBotId("  @Special#Bot$  ", [])).toBe("special-bot");
  });

  it("falls back to bot-<n> for Chinese or non-ASCII names", () => {
    expect(deriveBotId("架构评审助手", [])).toBe("bot-1");
    expect(deriveBotId("翻译助手", ["bot-1"])).toBe("bot-2");
    expect(deriveBotId("小明", ["bot-1", "bot-2", "bot-3"])).toBe("bot-4");
  });

  it("falls back to bot-1 for empty or whitespace-only name", () => {
    expect(deriveBotId("", [])).toBe("bot-1");
    expect(deriveBotId("   ", ["bot-1"])).toBe("bot-2");
  });

  it("resolves name collisions by appending a counter", () => {
    expect(deriveBotId("coder", ["coder"])).toBe("coder-2");
    expect(deriveBotId("coder", ["coder", "coder-2"])).toBe("coder-3");
  });

  it("enforces maximum 32 characters length limit", () => {
    const longName = "a-very-long-bot-name-that-exceeds-thirty-two-chars";
    const id = deriveBotId(longName, []);
    expect(id.length).toBeLessThanOrEqual(32);
    expect(/^[a-z0-9-]{1,32}$/.test(id)).toBe(true);
    expect(id.endsWith("-")).toBe(false);
  });

  it("enforces 32 characters length limit even when resolving collision", () => {
    const longName = "a".repeat(32);
    const id1 = deriveBotId(longName, []);
    expect(id1.length).toBe(32);

    const id2 = deriveBotId(longName, [id1]);
    expect(id2.length).toBeLessThanOrEqual(32);
    expect(id2).toBe(`${"a".repeat(30)}-2`);
    expect(/^[a-z0-9-]{1,32}$/.test(id2)).toBe(true);
  });
});
