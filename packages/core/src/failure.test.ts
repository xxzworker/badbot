import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vitest";
import { classifyModelFailure, type FailureCategory } from "./failure.js";

const cases: Array<{ input: unknown; category: FailureCategory; retryable: boolean }> = [
  { input: "429 too many requests", category: "rate_limit", retryable: true },
  { input: new Error("401 unauthorized"), category: "auth", retryable: false },
  { input: "400 invalid parameter", category: "parameter", retryable: false },
  { input: "fetch failed", category: "network", retryable: true },
  { input: "503 service unavailable", category: "server", retryable: true },
  { input: "prompt is too long", category: "context_overflow", retryable: false },
  { input: "unrecognized provider problem", category: "unknown", retryable: false },
  { input: "429 insufficient_quota", category: "rate_limit", retryable: false },
  { input: "429 billing", category: "rate_limit", retryable: false },
  { input: "429 out of budget", category: "rate_limit", retryable: false },
  {
    input: '402: {"message":"Insufficient Balance","type":"insufficient_balance_error","code":"invalid_request_error"}',
    category: "rate_limit",
    retryable: false,
  },
  { input: "overloaded", category: "server", retryable: true },
  { input: "socket hang up", category: "network", retryable: true },
  {
    input: '400 {"error":{"message":"Content Exists Risk (request_id: req-1)","type":"invalid_request_error","code":"invalid_request_error"}}',
    category: "content_filter",
    retryable: false,
  },
  {
    input: '400 {"error":{"code":"data_inspection_failed","message":"Input data may contain inappropriate content.","type":"data_inspection_failed"}}',
    category: "content_filter",
    retryable: false,
  },
  {
    input: '400 {"contentFilter":[{"level":1,"role":"user"}],"error":{"code":"1301","message":"系统检测到输入或生成内容可能包含不安全或敏感内容，请您避免输入易产生敏感内容的提示语"}}',
    category: "content_filter",
    retryable: false,
  },
  {
    input: '400 {"error":{"message":"The request was rejected because it was considered high risk","param":"prompt","type":"content_filter"}}',
    category: "content_filter",
    retryable: false,
  },
  { input: "Provider finish_reason: content_filter", category: "content_filter", retryable: false },
  { input: "Provider finish_reason: sensitive", category: "content_filter", retryable: false },
  { input: "400 InputTextSensitiveContentDetected", category: "content_filter", retryable: false },
];

describe("classifyModelFailure", () => {
  it.each(cases)("classifies $input", ({ input, category, retryable }) => {
    const result = classifyModelFailure(input);
    expect(result).toMatchObject({ category, retryable });
    expect(result.message).toMatch(/[\u4e00-\u9fff]/);
    expect(result.message).not.toContain(input instanceof Error ? input.message : String(input));
  });

  it("uses the assistant message's provider when pi detects overflow", () => {
    const message = { ...fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 status code (no body)" }), provider: "cerebras" };
    expect(classifyModelFailure(undefined, message)).toMatchObject({ category: "context_overflow", retryable: false });
  });

  it("does not retry overflow even if pi also recognizes transient wording", () => {
    expect(classifyModelFailure("prompt is too long: server error")).toMatchObject({ category: "context_overflow", retryable: false });
  });
});
