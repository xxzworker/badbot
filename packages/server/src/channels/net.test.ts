import { describe, expect, it } from "vitest";
import { isPreConnectError, timeoutSignal } from "./net.js";

function fetchFailed(code: string): TypeError {
  return new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
}

describe("isPreConnectError", () => {
  it("accepts failures before a connection was made", () => {
    expect(isPreConnectError(fetchFailed("ECONNREFUSED"))).toBe(true);
    expect(isPreConnectError(fetchFailed("ENOTFOUND"))).toBe(true);
    expect(isPreConnectError(fetchFailed("UND_ERR_CONNECT_TIMEOUT"))).toBe(true);
    // Happy eyeballs reports one refusal per address.
    const both = new AggregateError([Object.assign(new Error("v6"), { code: "ECONNREFUSED" })], "all failed");
    expect(isPreConnectError(new TypeError("fetch failed", { cause: both }))).toBe(true);
  });

  it("rejects failures that may follow a delivered request", () => {
    expect(isPreConnectError(fetchFailed("ECONNRESET"))).toBe(false);
    expect(isPreConnectError(fetchFailed("UND_ERR_HEADERS_TIMEOUT"))).toBe(false);
    expect(isPreConnectError(new DOMException("timed out", "TimeoutError"))).toBe(false);
    expect(isPreConnectError("ECONNREFUSED")).toBe(false);
  });

  it("survives a cause cycle", () => {
    const error: Error & { cause?: unknown } = new Error("loop");
    error.cause = error;
    expect(isPreConnectError(error)).toBe(false);
  });
});

describe("timeoutSignal", () => {
  it("follows the caller's signal and adds a deadline", async () => {
    const controller = new AbortController();
    const signal = timeoutSignal(60_000, controller.signal);
    expect(signal.aborted).toBe(false);
    controller.abort();
    expect(signal.aborted).toBe(true);
    const deadline = timeoutSignal(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(deadline.aborted).toBe(true);
  });
});
