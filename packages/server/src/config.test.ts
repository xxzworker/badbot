import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONTEXT_BUDGET_TOKENS,
  parseCacheRetention,
  parseContextBudget,
  parseSessionIdleMinutes,
  parseTrustProxy,
  loadConfig,
} from "./config.js";

describe("PIBOT_TRUST_PROXY", () => {
  it("is off by default", () => {
    expect(parseTrustProxy(undefined)).toEqual({ trustProxy: false, trustedProxies: [] });
    expect(parseTrustProxy("0")).toEqual({ trustProxy: false, trustedProxies: [] });
    expect(parseTrustProxy("false")).toEqual({ trustProxy: false, trustedProxies: [] });
  });
  it("trusts loopback for 1/true", () => {
    expect(parseTrustProxy("1")).toEqual({ trustProxy: true, trustedProxies: [] });
    expect(parseTrustProxy("true")).toEqual({ trustProxy: true, trustedProxies: [] });
  });
  it("accepts a comma list of addresses", () => {
    expect(parseTrustProxy(" 127.0.0.1, 172.16.0.0/12 ,")).toEqual({
      trustProxy: true,
      trustedProxies: ["127.0.0.1", "172.16.0.0/12"],
    });
  });
});

describe("PIBOT_LOCAL_LOGIN", () => {
  it("refuses non-loopback bind hosts", () => {
    expect(() => loadConfig({ PIBOT_LOCAL_LOGIN: "1", PIBOT_HOST: "0.0.0.0" })).toThrow(/回环地址/);
    expect(() => loadConfig({ PIBOT_LOCAL_LOGIN: "1", PIBOT_HOST: "127.attacker.example" })).toThrow(/回环地址/);
    expect(loadConfig({ PIBOT_LOCAL_LOGIN: "1", PIBOT_HOST: "localhost" }).localLogin).toBe(true);
  });
});

describe("PIBOT_SESSION_IDLE_MINUTES", () => {
  it("defaults to thirty minutes and accepts zero", () => {
    expect(parseSessionIdleMinutes(undefined)).toBe(30);
    expect(parseSessionIdleMinutes("0")).toBe(0);
    expect(parseSessionIdleMinutes("1.5")).toBe(1.5);
  });

  it("rejects invalid values", () => {
    expect(() => parseSessionIdleMinutes("-1")).toThrow(/non-negative/);
    expect(() => parseSessionIdleMinutes("nope")).toThrow(/non-negative/);
  });
});

describe("PIBOT_CONTEXT_BUDGET / PIBOT_CACHE_RETENTION", () => {
  it("defaults to a 128k budget and long retention", () => {
    expect(parseContextBudget(undefined)).toBe(DEFAULT_CONTEXT_BUDGET_TOKENS);
    expect(parseContextBudget("0")).toBe(0);
    expect(parseContextBudget("200000")).toBe(200_000);
    expect(parseCacheRetention(undefined)).toBe("long");
    expect(parseCacheRetention("short")).toBe("short");
  });

  it("rejects budgets too small to hold a compaction reserve", () => {
    expect(() => parseContextBudget("1000")).toThrow(/32000/);
    expect(() => parseContextBudget("-1")).toThrow(/32000/);
    expect(() => parseCacheRetention("forever")).toThrow(/short\|long/);
  });
});
