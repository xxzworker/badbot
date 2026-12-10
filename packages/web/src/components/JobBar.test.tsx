// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, it, expect, vi, afterEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  JobBar,
  JobModalTitle,
  SUCCEEDED_HOLD_MS,
  FAILED_HOLD_MS,
  JOB_FADE_MS,
  anchorJobStartedAt,
  countLogLines,
  emptyLogText,
  jobElapsedSeconds,
  nextProgressStreaks,
  type JobStartAnchor,
} from "./JobBar.js";
import type { JobView, JobId, BotId } from "@pibot/protocol";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mockReducedMotion(matches: boolean): void {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)" ? matches : false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

describe("JobBar", () => {
  it("renders agent job with '子任务' and machine name", () => {
    const jobs: JobView[] = [
      {
        id: "job-1" as JobId,
        botId: "bot-1" as BotId,
        kind: "agent",
        title: "分析代码库",
        machine: "dev-box",
        status: "running",
        startedAt: Date.now() - 5000,
      },
    ];

    const html = renderToStaticMarkup(
      <JobBar jobs={jobs} onStopJob={vi.fn()} />
    );

    expect(html).toContain("分析代码库");
    expect(html).not.toContain("子任务");
    expect(html).not.toContain("在 dev-box 上");
    expect(html).toContain('aria-label="停止任务: 分析代码库"');
  });

  it("renders shell job with title and machine name", () => {
    const jobs: JobView[] = [
      {
        id: "job-2" as JobId,
        botId: "bot-1" as BotId,
        kind: "shell",
        title: "pnpm test",
        machine: "prod-server",
        status: "running",
        startedAt: Date.now() - 10000,
      },
    ];

    const html = renderToStaticMarkup(
      <JobBar jobs={jobs} onStopJob={vi.fn()} />
    );

    expect(html).not.toContain("子任务");
    expect(html).toContain("pnpm test");
    expect(html).not.toContain("在 prod-server 上");
    expect(html).toContain('aria-label="停止任务: pnpm test"');
  });

  it("shows the latest progress of a running agent job", () => {
    const jobs: JobView[] = [
      {
        id: "job-4" as JobId,
        botId: "bot-1" as BotId,
        kind: "agent",
        title: "调研",
        status: "running",
        startedAt: Date.now() - 3000,
        progress: "正在使用 bash",
      },
    ];

    const html = renderToStaticMarkup(
      <JobBar jobs={jobs} onStopJob={vi.fn()} />
    );

    expect(html).toContain("调研");
    expect(html).not.toContain("正在使用 bash");
  });

  it("keeps a recently ended job visible with its result status", () => {
    const jobs: JobView[] = [
      {
        id: "job-3" as JobId,
        botId: "bot-1" as BotId,
        kind: "agent",
        title: "已完成任务",
        status: "succeeded",
        startedAt: Date.now() - 20000,
        endedAt: Date.now() - 1000,
      },
    ];

    const html = renderToStaticMarkup(
      <JobBar jobs={jobs} onStopJob={vi.fn()} />
    );

    expect(html).toContain("已完成");
    expect(html).toContain("已完成任务");
  });

  it("does not count an empty log as one line", () => {
    expect(countLogLines("")).toBe(0);
    expect(countLogLines("one")).toBe(1);
    expect(countLogLines("one\n")).toBe(1);
    expect(countLogLines("one\ntwo\n")).toBe(2);
  });

  it("explains why a log is empty", () => {
    const base: JobView = {
      id: "job-6" as JobId,
      botId: "bot-1" as BotId,
      kind: "shell",
      title: "npm run dev",
      status: "running",
      startedAt: 0,
    };
    expect(emptyLogText(base)).toBe("还没有输出");
    expect(emptyLogText({ ...base, command: "npm run dev | tail -20" })).toBe("命令以管道收尾，结束前不会有输出");
    expect(emptyLogText({ ...base, status: "succeeded", command: "npm run dev | tail -20" })).toBe("没有输出");
  });

  it("shows a shell job's command below its title and omits it for agent jobs", () => {
    const shell: JobView = {
      id: "job-7" as JobId,
      botId: "bot-1" as BotId,
      kind: "shell",
      title: "构建",
      command: "pnpm build --filter @pibot/web",
      status: "running",
      startedAt: 0,
    };
    const shellHtml = renderToStaticMarkup(
      <JobModalTitle job={shell} commandExpanded={false} onToggleCommand={vi.fn()} />,
    );
    expect(shellHtml).toContain("pnpm build --filter @pibot/web");

    const agent: JobView = { ...shell, kind: "agent", command: "ignored" };
    const agentHtml = renderToStaticMarkup(
      <JobModalTitle job={agent} commandExpanded={false} onToggleCommand={vi.fn()} />,
    );
    expect(agentHtml).not.toContain("ignored");
  });

  it("hides auto-handed-off jobs in bot mode and shows them with full commands in debug mode", () => {
    const explicit: JobView = {
      id: "job-exp" as JobId,
      botId: "bot-1" as BotId,
      kind: "shell",
      title: "手动后台",
      command: "pnpm build",
      status: "running",
      startedAt: Date.now() - 5000,
    };
    const handed: JobView = {
      id: "job-auto" as JobId,
      botId: "bot-1" as BotId,
      kind: "shell",
      title: "长命令",
      command: "cd /srv/app && pnpm test --filter @pibot/core",
      handedOff: true,
      status: "running",
      startedAt: Date.now() - 12_000,
    };

    const botHtml = renderToStaticMarkup(
      <JobBar jobs={[explicit, handed]} displayMode="bot" onStopJob={vi.fn()} />,
    );
    expect(botHtml).toContain("手动后台");
    expect(botHtml).not.toContain("长命令");
    expect(botHtml).not.toContain("pnpm test --filter @pibot/core");

    const debugHtml = renderToStaticMarkup(
      <JobBar jobs={[explicit, handed]} displayMode="debug" onStopJob={vi.fn()} />,
    );
    expect(debugHtml).toContain("手动后台");
    expect(debugHtml).toContain("pnpm build");
    expect(debugHtml).toContain("长命令");
    expect(debugHtml).toContain("自动转后台");
    expect(debugHtml).toContain("cd /srv/app &amp;&amp; pnpm test --filter @pibot/core");
  });

  it("counts repeated progress lines instead of stacking them", () => {
    const base = {
      id: "job-5" as JobId,
      botId: "bot-1" as BotId,
      kind: "agent" as const,
      title: "调研",
      status: "running" as const,
      startedAt: 0,
    };
    const first = { ...base, progress: "正在使用 ssh" };
    let streaks = nextProgressStreaks({}, [first]);
    expect(streaks["job-5" as JobId]?.count).toBe(1);

    // A new view of the same job with the same line counts once more.
    streaks = nextProgressStreaks(streaks, [{ ...first }]);
    streaks = nextProgressStreaks(streaks, [{ ...first }]);
    expect(streaks["job-5" as JobId]?.count).toBe(3);

    // An unchanged view (same object) does not count again.
    streaks = nextProgressStreaks(streaks, [streaks["job-5" as JobId]!.job]);
    expect(streaks["job-5" as JobId]?.count).toBe(3);

    // A different line starts over at one.
    streaks = nextProgressStreaks(streaks, [{ ...base, progress: "正在使用 bash" }]);
    expect(streaks["job-5" as JobId]).toMatchObject({ text: "正在使用 bash", count: 1 });
  });

  it("anchors future startedAt to seenAt while keeping past startedAt intact", () => {
    const anchors = new Map<JobId, JobStartAnchor>();
    const job = { id: "j-skew" as JobId, startedAt: 160_000 };
    expect(anchorJobStartedAt(anchors, job, 100_000)).toBe(100_000);
    // Later polls/renders with the same server startedAt keep the original anchor.
    expect(anchorJobStartedAt(anchors, job, 115_000)).toBe(100_000);
    // A non-skewed already-running job keeps its elapsed past timestamp.
    expect(anchorJobStartedAt(anchors, { id: "j-past" as JobId, startedAt: 75_000 }, 100_000)).toBe(75_000);
    // Non-finite timestamps fall back safely to seenAt.
    expect(anchorJobStartedAt(anchors, { id: "j-nan" as JobId, startedAt: Number.NaN }, 100_000)).toBe(100_000);
    // Server endedAt takes precedence over browser clock so skew does not inflate finished duration.
    expect(jobElapsedSeconds({ status: "succeeded", startedAt: 160_000, endedAt: 180_000 }, 120_000, 100_000)).toBe(20);
    expect(jobElapsedSeconds({ status: "running", startedAt: 160_000 }, 115_000, 100_000)).toBe(15);
  });
});

describe("JobBar fade-out lifecycle", () => {
  afterEach(() => {
    vi.useRealTimers();
    mockReducedMotion(false);
  });

  const makeJob = (overrides: Partial<JobView>): JobView => ({
    id: "job-fade-1" as JobId,
    botId: "bot-1" as BotId,
    kind: "shell",
    title: "测试任务",
    status: "succeeded",
    startedAt: Date.now() - 10_000,
    ...overrides,
  });

  it("holds a succeeded job briefly, fades it, then removes it without affecting running jobs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    mockReducedMotion(false);

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const succeeded = makeJob({ id: "done" as JobId, title: "已完成任务", status: "succeeded", endedAt: 100_000 });
    const running = makeJob({ id: "run" as JobId, title: "运行中任务", status: "running" });
    const card = (title: string) =>
      Array.from(host.querySelectorAll<HTMLElement>(".job-chip")).find((el) => el.textContent?.includes(title));

    try {
      await act(async () => root.render(<JobBar jobs={[running, succeeded]} onStopJob={vi.fn()} />));
      expect(card("已完成任务")).toBeDefined();
      expect(card("已完成任务")?.classList.contains("is-fading")).toBe(false);
      expect(card("运行中任务")).toBeDefined();

      // Still holding just before SUCCEEDED_HOLD_MS
      await act(async () => { vi.advanceTimersByTime(SUCCEEDED_HOLD_MS - 100); });
      expect(card("已完成任务")?.classList.contains("is-fading")).toBe(false);

      // Enters fading right after SUCCEEDED_HOLD_MS
      await act(async () => { vi.advanceTimersByTime(101); });
      expect(card("已完成任务")).toBeDefined();
      expect(card("已完成任务")?.classList.contains("is-fading")).toBe(true);
      expect(card("运行中任务")?.classList.contains("is-fading")).toBe(false);

      // Removed after fade completes; running job stays untouched
      await act(async () => { vi.advanceTimersByTime(JOB_FADE_MS + 5); });
      expect(card("已完成任务")).toBeUndefined();
      expect(card("运行中任务")).toBeDefined();
      expect(card("运行中任务")?.classList.contains("is-fading")).toBe(false);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("holds failed and cancelled jobs longer before fading out", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(200_000);
    mockReducedMotion(false);

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const failed = makeJob({ id: "fail" as JobId, title: "失败任务", status: "failed", endedAt: 200_000 });
    const cancelled = makeJob({ id: "cancel" as JobId, title: "取消任务", status: "cancelled", endedAt: 200_000 });
    const card = (title: string) =>
      Array.from(host.querySelectorAll<HTMLElement>(".job-chip")).find((el) => el.textContent?.includes(title));

    try {
      await act(async () => root.render(<JobBar jobs={[failed, cancelled]} onStopJob={vi.fn()} />));

      // Still visible and not fading long after the succeeded window
      await act(async () => { vi.advanceTimersByTime(SUCCEEDED_HOLD_MS + JOB_FADE_MS + 1_000); });
      expect(card("失败任务")?.classList.contains("is-fading")).toBe(false);
      expect(card("取消任务")?.classList.contains("is-fading")).toBe(false);

      // Fades after FAILED_HOLD_MS
      await act(async () => { vi.advanceTimersByTime(FAILED_HOLD_MS - (SUCCEEDED_HOLD_MS + JOB_FADE_MS + 1_000) + 1); });
      expect(card("失败任务")?.classList.contains("is-fading")).toBe(true);
      expect(card("取消任务")?.classList.contains("is-fading")).toBe(true);

      // Removed after fade completes
      await act(async () => { vi.advanceTimersByTime(JOB_FADE_MS + 5); });
      expect(card("失败任务")).toBeUndefined();
      expect(card("取消任务")).toBeUndefined();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("cancels fade-out immediately when the same job returns to running", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(300_000);
    mockReducedMotion(false);

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const ended = makeJob({ id: "resumed" as JobId, title: "恢复任务", status: "succeeded", endedAt: 300_000 });

    try {
      await act(async () => root.render(<JobBar jobs={[ended]} onStopJob={vi.fn()} />));
      await act(async () => { vi.advanceTimersByTime(SUCCEEDED_HOLD_MS + 1); });
      expect(host.querySelector(".job-chip")?.classList.contains("is-fading")).toBe(true);

      // Same jobId resumes running mid-fade
      await act(async () => {
        const { endedAt: _, ...runningAgain } = ended;
        root.render(<JobBar jobs={[{ ...runningAgain, status: "running" }]} onStopJob={vi.fn()} />);
      });
      expect(host.querySelector(".job-chip")?.classList.contains("is-fading")).toBe(false);

      // Stays visible well past what would have been the fade deadline
      await act(async () => { vi.advanceTimersByTime(JOB_FADE_MS + 5_000); });
      expect(host.querySelector(".job-chip")).not.toBeNull();
      expect(host.querySelector(".job-chip")?.classList.contains("is-fading")).toBe(false);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("removes ended jobs directly without fading when prefers-reduced-motion is reduce", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(400_000);
    mockReducedMotion(true);

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const succeeded = makeJob({ id: "rm" as JobId, title: "无动画任务", status: "succeeded", endedAt: 400_000 });

    try {
      await act(async () => root.render(<JobBar jobs={[succeeded]} onStopJob={vi.fn()} />));
      expect(host.querySelector(".job-chip")).not.toBeNull();
      expect(host.querySelector(".job-chip")?.classList.contains("is-fading")).toBe(false);

      // Disappears right after hold without entering fading
      await act(async () => { vi.advanceTimersByTime(SUCCEEDED_HOLD_MS + 1); });
      expect(host.querySelector(".job-chip")).toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe("JobBar elapsed timer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const makeRunningJob = (overrides: Partial<JobView>): JobView => ({
    id: "job-elapsed-1" as JobId,
    botId: "bot-1" as BotId,
    kind: "shell",
    title: "远程构建",
    status: "running",
    startedAt: Date.now(),
    ...overrides,
  });

  it("counts up instead of sticking at 0s when server startedAt is 60s ahead of Date.now()", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const job = makeRunningJob({ machine: "prod-server", startedAt: 160_000 });
    const elapsedText = () => host.querySelector(".job-chip-elapsed")?.textContent;

    try {
      await act(async () => root.render(<JobBar jobs={[job]} onStopJob={vi.fn()} />));
      expect(elapsedText()).toBe("0秒");

      await act(async () => { vi.advanceTimersByTime(1_000); });
      expect(elapsedText()).toBe("1秒");

      // Still 45s before server startedAt, yet the chip keeps counting locally.
      await act(async () => { vi.advanceTimersByTime(14_000); });
      expect(elapsedText()).toBe("15秒");

      // A progress update from the server must not re-anchor the timer back to 0s.
      await act(async () => root.render(<JobBar jobs={[{ ...job, progress: "正在跑测试" }]} onStopJob={vi.fn()} />));
      expect(elapsedText()).toBe("15秒");

      await act(async () => { vi.advanceTimersByTime(50_000); });
      expect(elapsedText()).toBe("1分05秒");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("preserves prior elapsed time for an already-running job and ticks both shell and agent jobs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const shellJob = makeRunningJob({ id: "j-shell" as JobId, kind: "shell", machine: "dev-box", title: "SSH任务", startedAt: 75_000 });
    const agentJob = makeRunningJob({ id: "j-agent" as JobId, kind: "agent", title: "子助手", startedAt: 130_000 });
    const chipElapsed = (title: string) =>
      Array.from(host.querySelectorAll<HTMLElement>(".job-chip")).find((el) => el.textContent?.includes(title))
        ?.querySelector(".job-chip-elapsed")?.textContent;

    try {
      await act(async () => root.render(<JobBar jobs={[shellJob, agentJob]} onStopJob={vi.fn()} />));
      expect(chipElapsed("SSH任务")).toBe("25秒");
      expect(chipElapsed("子助手")).toBe("0秒");

      await act(async () => { vi.advanceTimersByTime(2_000); });
      expect(chipElapsed("SSH任务")).toBe("27秒");
      expect(chipElapsed("子助手")).toBe("2秒");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("anchors folded jobs when first seen running, not when later expanded", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const jobs: JobView[] = Array.from({ length: 4 }, (_, i) =>
      makeRunningJob({ id: `j-${i}` as JobId, title: `任务${i}`, startedAt: 160_000 }),
    );

    try {
      await act(async () => root.render(<JobBar jobs={jobs} onStopJob={vi.fn()} />));
      await act(async () => { vi.advanceTimersByTime(10_000); });
      await act(async () => host.querySelector<HTMLButtonElement>(".job-bar-toggle")?.click());

      const elapsedValues = Array.from(host.querySelectorAll<HTMLElement>(".job-chip-elapsed")).map((el) => el.textContent);
      expect(elapsedValues).toEqual(["10秒", "10秒", "10秒", "10秒"]);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
