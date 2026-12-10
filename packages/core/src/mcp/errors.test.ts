import { describe, expect, it } from "vitest";
import { errorText, mcpErrorSummary } from "./errors.js";

function fetchFailed(code: string, message: string): Error {
  const cause = Object.assign(new Error(message), { code });
  return new TypeError("fetch failed", { cause });
}

describe("errorText", () => {
  it("reads the cause fetch hides under its message", () => {
    expect(errorText(fetchFailed("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:8931"))).toBe(
      "fetch failed: connect ECONNREFUSED 127.0.0.1:8931",
    );
    expect(errorText(fetchFailed("UND_ERR_SOCKET", "other side closed"))).toBe(
      "fetch failed: other side closed (UND_ERR_SOCKET)",
    );
    expect(errorText("plain")).toBe("plain");
  });
});

describe("mcpErrorSummary", () => {
  it("names a refused connection, a host that does not resolve, and any other failed fetch", () => {
    expect(mcpErrorSummary(errorText(fetchFailed("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:1")))).toBe(
      "连接被拒绝，服务器可能没在跑",
    );
    expect(mcpErrorSummary(errorText(fetchFailed("ENOTFOUND", "getaddrinfo ENOTFOUND mcp.example")))).toBe(
      "找不到这个地址，请检查 URL 里的主机名",
    );
    expect(mcpErrorSummary(errorText(fetchFailed("UND_ERR_SOCKET", "other side closed")))).toBe(
      "连不上服务器，请检查地址和网络",
    );
  });
});
