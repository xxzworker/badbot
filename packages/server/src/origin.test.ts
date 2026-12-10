import { describe, expect, it } from "vitest";
import { originAllowed, rateLimitKey, setupAllowedHere } from "./auth.js";

describe("originAllowed", () => {
  it("accepts the page this server serves, directly or behind a proxy", () => {
    expect(originAllowed("http://localhost:5173", "localhost:5173")).toBe(true);
    expect(originAllowed("http://127.0.0.1:8787", "127.0.0.1:8787")).toBe(true);
    expect(originAllowed("https://pibot.example.com", "pibot.example.com")).toBe(true);
    expect(originAllowed("https://pibot.example.com:8443", "pibot.example.com")).toBe(true);
    expect(originAllowed(undefined, "localhost:8787")).toBe(true);
  });

  it("refuses other sites and other local ports", () => {
    expect(originAllowed("https://evil.example", "pibot.example.com")).toBe(false);
    expect(originAllowed("http://localhost:3000", "localhost:8787")).toBe(false);
    expect(originAllowed("http://localhost:3000", "pibot.example.com")).toBe(false);
    expect(originAllowed("http://localhost:8787", undefined)).toBe(false);
    expect(originAllowed("http://localhost:8787", "evil@localhost:8787")).toBe(false);
  });
});

describe("setupAllowedHere", () => {
  const loopback = { ip: "127.0.0.1", remoteAddress: "127.0.0.1" };

  it("allows the server's own browser and an ssh tunnel", () => {
    expect(setupAllowedHere({ ...loopback, headers: { host: "localhost:8787" } })).toBe(true);
    expect(
      setupAllowedHere({ ...loopback, headers: { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787" } }),
    ).toBe(true);
  });

  it("refuses DNS rebinding, proxies and remote sockets", () => {
    expect(
      setupAllowedHere({ ...loopback, headers: { host: "evil.example:8787", origin: "http://evil.example:8787" } }),
    ).toBe(false);
    expect(setupAllowedHere({ ...loopback, headers: { host: "localhost:8787", origin: "http://localhost:3000" } })).toBe(false);
    expect(setupAllowedHere({ ...loopback, headers: { host: "localhost", "x-forwarded-for": "1.2.3.4" } })).toBe(false);
    expect(setupAllowedHere({ ip: "10.0.0.5", remoteAddress: "10.0.0.5", headers: { host: "localhost" } })).toBe(false);
    expect(setupAllowedHere({ ...loopback, headers: {} })).toBe(false);
  });

  it("does not treat a domain beginning with 127 as a loopback address", () => {
    expect(setupAllowedHere({ ...loopback, headers: { host: "127.attacker.example:8787", origin: "http://127.attacker.example:8787" } })).toBe(false);
  });
});

describe("rateLimitKey", () => {
  it("groups an IPv6 /64 and leaves IPv4 alone", () => {
    expect(rateLimitKey("2001:db8:1:2:aaaa::1")).toBe(rateLimitKey("2001:0db8:1:2:ffff:ffff:ffff:ffff"));
    expect(rateLimitKey("2001:db8:1:2::1")).not.toBe(rateLimitKey("2001:db8:1:3::1"));
    expect(rateLimitKey("::1")).toBe("0:0:0:0::/64");
    expect(rateLimitKey("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(rateLimitKey("203.0.113.9")).toBe("203.0.113.9");
  });
});
