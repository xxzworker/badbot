import { describe, expect, it } from "vitest";
import { sanitizeMcpToolName, uniqueMcpToolName } from "./names.js";

describe("sanitizeMcpToolName", () => {
  it("builds mcp__server__tool and strips illegal characters", () => {
    expect(sanitizeMcpToolName("github", "list-issues")).toBe("mcp__github__list_issues");
    expect(sanitizeMcpToolName("my-bot", "do.thing")).toBe("mcp__my_bot__do_thing");
  });

  it("clips to 64 characters", () => {
    const name = sanitizeMcpToolName("a".repeat(40), "b".repeat(40));
    expect(name.length).toBe(64);
    expect(name.startsWith("mcp__")).toBe(true);
  });

  it("avoids collisions with a numeric suffix", () => {
    const first = uniqueMcpToolName("s", "t", new Set());
    const second = uniqueMcpToolName("s", "t", new Set([first]));
    expect(first).toBe("mcp__s__t");
    expect(second).toBe("mcp__s__t_2");
  });

  it("keeps the tool name when a long server name forces a clip", () => {
    const name = sanitizeMcpToolName("a".repeat(60), "list_issues");
    expect(name.length).toBe(64);
    expect(name.startsWith("mcp__aaaa")).toBe(true);
    expect(name.endsWith("__list_issues")).toBe(true);
  });

  it("keeps the tool name when a collision adds a suffix", () => {
    const first = uniqueMcpToolName("a".repeat(60), "list_issues", new Set());
    const second = uniqueMcpToolName("a".repeat(60), "list_issues", new Set([first]));
    expect(second.length).toBeLessThanOrEqual(64);
    expect(second.endsWith("__list_issues_2")).toBe(true);
    expect(second).not.toBe(first);
  });

  it("clips a tool name only when it cannot fit the whole budget", () => {
    const name = sanitizeMcpToolName("s", "t".repeat(80));
    expect(name.length).toBe(64);
    expect(name.startsWith("mcp__s__ttt")).toBe(true);
  });

  it("keeps more than 99 clipped tool names unique", () => {
    const taken = new Set<string>();
    for (let index = 0; index < 125; index += 1) {
      const name = uniqueMcpToolName("server", `${"tool".repeat(20)}_${String(index)}`, taken);
      expect(taken.has(name)).toBe(false);
      expect(name.length).toBeLessThanOrEqual(64);
      taken.add(name);
    }
  });
});
