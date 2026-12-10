// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { JobView } from "@pibot/protocol";
vi.mock("../ui/Modal.js", () => ({
  Modal: ({ description, children }: { description?: React.ReactNode; children: React.ReactNode }) => (
    <div role="dialog">
      {description !== undefined && <p className="mock-modal-desc">{description}</p>}
      {children}
    </div>
  ),
}));
vi.mock("../api/index.js", () => ({ api: { getJobLog: async () => "任务输出" } }));
import { JobBar } from "./JobBar.js";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
it("keeps the log dialog open when the last running job finishes", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const job: JobView = { id: "j", botId: "b", kind: "shell", title: "构建", status: "running", startedAt: Date.now() };
  Element.prototype.scrollIntoView = vi.fn();
  const stop = async () => {};
  try {
    await act(async () => root.render(<JobBar jobs={[job]} onStopJob={stop} />));
    await act(async () => host.querySelector<HTMLElement>(".job-chip")!.click());
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("任务输出");
    await act(async () => root.render(<JobBar jobs={[{ ...job, status: "succeeded" }]} onStopJob={stop} />));
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("任务输出");
  } finally { act(() => root.unmount()); host.remove(); }
});

it("folds a long strip to two cards and a row that opens the rest", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const jobs: JobView[] = Array.from({ length: 8 }, (_, i) => ({
    id: `j${i}`, botId: "b", kind: "shell", title: `任务${i}`, status: "running", startedAt: Date.now(),
  }));
  const cards = () => host.querySelectorAll(".job-chip:not(.job-bar-toggle)").length;
  const toggle = () => host.querySelector<HTMLButtonElement>(".job-bar-toggle");
  try {
    await act(async () => root.render(<JobBar jobs={jobs} onStopJob={async () => {}} />));
    expect(cards()).toBe(2);
    expect(toggle()?.textContent).toBe("还有 6 个后台任务");
    await act(async () => toggle()!.click());
    expect(cards()).toBe(8);
    expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
    await act(async () => root.render(<JobBar jobs={jobs.slice(0, 3)} onStopJob={async () => {}} />));
    expect(cards()).toBe(3);
    expect(toggle()).toBeNull();
  } finally { act(() => root.unmount()); host.remove(); }
});

afterEach(() => {
  vi.useRealTimers();
});

it("counts elapsed time in the details modal when startedAt is ahead of Date.now() and uses server duration once ended", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const job: JobView = {
    id: "j-skew",
    botId: "b",
    kind: "shell",
    title: "远端编译",
    machine: "remote-box",
    status: "running",
    startedAt: 160_000,
  };
  Element.prototype.scrollIntoView = vi.fn();
  const stop = async () => {};
  try {
    await act(async () => root.render(<JobBar jobs={[job]} onStopJob={stop} />));
    await act(async () => host.querySelector<HTMLElement>(".job-chip")?.click());
    expect(host.querySelector('[role="dialog"] .mock-modal-desc')?.textContent).toContain("已运行 0秒");

    await act(async () => { vi.advanceTimersByTime(15_000); });
    expect(host.querySelector('[role="dialog"] .mock-modal-desc')?.textContent).toContain("已运行 15秒");

    // Server records endedAt on its own clock (20s after server startedAt).
    await act(async () => root.render(<JobBar jobs={[{ ...job, status: "succeeded", endedAt: 180_000 }]} onStopJob={stop} />));
    expect(host.querySelector('[role="dialog"] .mock-modal-desc')?.textContent).toContain("已运行 20秒");
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
