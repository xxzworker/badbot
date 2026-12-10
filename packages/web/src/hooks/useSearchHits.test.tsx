// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SearchResult } from "@pibot/protocol";
import { api } from "../api/index.js";
import type { ConversationKey } from "../types.js";
import { useSearchHits, type SearchHitsState } from "./useSearchHits.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let latest: SearchHitsState;
let root: Root;
let container: HTMLDivElement;

function Harness({ query, chat }: { query: string; chat?: ConversationKey | undefined }): null {
  latest = useSearchHits(query, true, [], [], chat);
  return null;
}

function render(query: string, chat?: ConversationKey): void {
  act(() => root.render(<Harness query={query} chat={chat} />));
}

beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("useSearchHits request lifecycle", () => {
  it("ignores an older response during the next query's debounce", async () => {
    let resolveOld!: (result: SearchResult) => void;
    const search = vi.spyOn(api, "search").mockImplementation(() => new Promise((resolve) => { resolveOld = resolve; }));
    render("旧查询");
    act(() => vi.advanceTimersByTime(200));
    render("新查询");
    await act(async () => resolveOld({ query: "旧查询", hits: [] }));
    expect(search).toHaveBeenCalledTimes(1);
    expect(latest.result).toBeNull();
  });

  it("exposes loading and failure before any successful result", async () => {
    let rejectSearch!: (error: Error) => void;
    vi.spyOn(api, "search").mockImplementation(() => new Promise((_, reject) => { rejectSearch = reject; }));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    render("查询");
    act(() => vi.advanceTimersByTime(200));
    expect(latest.loading).toBe(true);
    await act(async () => rejectSearch(new Error("offline")));
    expect(latest.loading).toBe(false);
    expect(latest.failed).toBe(true);
    expect(latest.groups).toEqual([]);
  });

  it("passes chat scope to api.search and re-requests when chat changes", async () => {
    const search = vi.spyOn(api, "search").mockResolvedValue({ query: "部署", hits: [] });
    render("部署", "bot:main");
    await act(async () => vi.advanceTimersByTime(200));
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenLastCalledWith("部署", "bot:main");

    render("部署", undefined);
    await act(async () => vi.advanceTimersByTime(200));
    expect(search).toHaveBeenCalledTimes(2);
    expect(search).toHaveBeenLastCalledWith("部署", undefined);
  });

});
