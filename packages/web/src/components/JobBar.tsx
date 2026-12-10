import React, { useEffect, useState, useRef } from "react";
import { bufferedPipeEnd, type JobId, type JobUsage, type JobView } from "@pibot/protocol";
import { Terminal, Bot, ChevronDown, ChevronUp, X } from "lucide-react";
import { jobDisplayTitle } from "../utils/format.js";
import { formatElapsed } from "../utils/activityProgress.js";
import { api } from "../api/index.js";
import type { DisplayMode } from "../utils/displayMode.js";
import { Button, IconButton, Modal, Spinner, useConfirm, useToast } from "../ui/index.js";

/** Tokens the coding agent reported itself; the same shape core accumulates. Shown in the job's
    details, not on the chip: a running counter is machinery, and on a phone it crowded the title. */
export function formatJobUsage(usage: JobUsage): string {
  const k = (value: number): string => (value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value));
  const parts = [`输入 ${k(usage.input)}`, `输出 ${k(usage.output)}`];
  if (usage.cacheRead > 0) parts.push(`缓存 ${k(usage.cacheRead)}`);
  return parts.join(" · ");
}

/** The modal is for reading an agent or a build, so it asks for far more than a chat-sized tail. */
export const JOB_LOG_TAIL_LINES = 2_000;

/** Real log lines; the empty placeholder is not part of the log, and a trailing newline ends the last line. */
export function countLogLines(text: string): number {
  if (text === "") return 0;
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  return body === "" ? 1 : body.split("\n").length;
}

/** What to show while the log is empty. A buffering pipe explains a long silence by itself. */
export function emptyLogText(job: JobView): string {
  if (job.status !== "running") return "没有输出";
  return bufferedPipeEnd(job.command ?? "") === undefined ? "还没有输出" : "命令以管道收尾，结束前不会有输出";
}

interface JobModalTitleProps {
  job: JobView;
  commandExpanded: boolean;
  onToggleCommand: () => void;
}

/** Icon, kind and title; a shell job's full command sits below and expands on click. */
export const JobModalTitle: React.FC<JobModalTitleProps> = ({ job, commandExpanded, onToggleCommand }) => (
  <div className="job-modal-title">
    <div className="job-modal-title-line">
      {job.kind === "agent" ? <Bot size={18} aria-hidden="true" /> : <Terminal size={18} aria-hidden="true" />}
      <span>
        {job.kind === "agent" ? "子任务" : "后台命令"}{jobDisplayTitle(job) === "后台命令" ? "" : ` · ${job.title}`}
      </span>
    </div>
    {job.kind === "shell" && job.command !== undefined && (
      <button
        type="button"
        className={`job-modal-command${commandExpanded ? " is-expanded" : ""}`}
        title={job.command}
        aria-expanded={commandExpanded}
        onClick={onToggleCommand}
      >
        {job.command}
      </button>
    )}
  </div>
);

/** Past this many running jobs the strip folds to its first few cards and a row that opens the rest. */
export const JOB_BAR_FOLD_AT = 3;
const JOB_BAR_FOLDED_SHOWN = 2;
export const SUCCEEDED_HOLD_MS = 5_000;
export const FAILED_HOLD_MS = 30_000;
export const JOB_FADE_MS = 450;

export type EndedJobPhase = "holding" | "fading" | "gone";

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** Lifecycle of an ended job card: hold briefly, fade + collapse smoothly, then unmount. */
export function endedJobPhase(
  job: JobView,
  now: number,
  endedAt: number,
  reducedMotion: boolean,
): EndedJobPhase {
  const holdMs = job.status === "succeeded" ? SUCCEEDED_HOLD_MS : FAILED_HOLD_MS;
  const fadeMs = reducedMotion ? 0 : JOB_FADE_MS;
  const age = now - endedAt;
  if (age < holdMs) return "holding";
  if (age < holdMs + fadeMs) return "fading";
  return "gone";
}

interface JobBarProps {
  jobs: JobView[];
  /** Normal mode hides auto-handed-off foreground commands; debug mode shows them with full commands. */
  displayMode?: DisplayMode;
  /** Resolves once the stop request is accepted; the job ends later, when its work actually stops. */
  onStopJob: (jobId: JobId) => Promise<void>;
}

/** How many progress updates in a row repeated the same line, and the job view that last showed it. */
interface ProgressStreak {
  job: JobView;
  text: string;
  count: number;
}

/** Advance the streaks for the jobs that changed; an unchanged job view keeps its streak. */
export function nextProgressStreaks(
  prev: Record<JobId, ProgressStreak>,
  jobs: JobView[],
): Record<JobId, ProgressStreak> {
  const next: Record<JobId, ProgressStreak> = {};
  for (const job of jobs) {
    if (job.status !== "running" || job.progress === undefined) continue;
    const before = prev[job.id];
    if (before !== undefined && before.job === job) {
      next[job.id] = before;
    } else if (before !== undefined && before.text === job.progress) {
      next[job.id] = { job, text: job.progress, count: before.count + 1 };
    } else {
      next[job.id] = { job, text: job.progress, count: 1 };
    }
  }
  return next;
}

/** Browser-anchored start time cached per job while its `serverStartedAt` is unchanged. */
export interface JobStartAnchor {
  serverStartedAt: number;
  localStartedAt: number;
}

/**
 * Anchor a job's start timestamp to the browser clock when first seen so clock skew
 * (a server clock ahead of the browser) never pins elapsed time at 0s. Only future
 * `startedAt` values are clamped to `seenAt`, keeping already-running jobs' elapsed
 * time intact across reloads and bot switches.
 */
export function anchorJobStartedAt(
  anchors: Map<JobId, JobStartAnchor>,
  job: Pick<JobView, "id" | "startedAt">,
  seenAt: number,
): number {
  const existing = anchors.get(job.id);
  if (existing !== undefined && existing.serverStartedAt === job.startedAt) {
    return existing.localStartedAt;
  }
  const localStartedAt = Number.isFinite(job.startedAt) ? Math.min(job.startedAt, seenAt) : seenAt;
  anchors.set(job.id, { serverStartedAt: job.startedAt, localStartedAt });
  return localStartedAt;
}

/**
 * Elapsed seconds for a job chip or details modal. Server `endedAt` shares the server
 * clock with `startedAt`; while running (or without `endedAt`), compare browser `now`
 * against the browser-anchored start time.
 */
export function jobElapsedSeconds(
  job: Pick<JobView, "status" | "startedAt" | "endedAt">,
  now: number,
  localStartedAt: number,
  fallbackEndedAt?: number,
): number {
  if (job.endedAt !== undefined) {
    return (job.endedAt - job.startedAt) / 1000;
  }
  const end = job.status === "running" ? now : (fallbackEndedAt ?? now);
  return (end - localStartedAt) / 1000;
}

export const JobBar: React.FC<JobBarProps> = ({ jobs, displayMode = "bot", onStopJob }) => {
  const [selectedJobId, setSelectedJobId] = useState<JobId | null>(null);
  const [logContent, setLogContent] = useState<string>("");
  const [logError, setLogError] = useState<string | undefined>(undefined);
  const [commandExpanded, setCommandExpanded] = useState(true);
  const [loadingLog, setLoadingLog] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [stopping, setStopping] = useState<ReadonlySet<JobId>>(() => new Set());
  const [expanded, setExpanded] = useState(false);
  const confirm = useConfirm();
  const toast = useToast();
  const logEndRef = useRef<HTMLDivElement>(null);
  const logBodyRef = useRef<HTMLDivElement | null>(null);
  const fallbackEndedAtRef = useRef<Map<JobId, number>>(new Map());
  const startAnchorsRef = useRef<Map<JobId, JobStartAnchor>>(new Map());

  // Hold ended jobs briefly so the owner sees the result, then fade + collapse them out.
  // Running jobs are unaffected, and a job returning to running cancels any fade immediately.
  const currentNow = Math.max(now, Date.now());
  const reducedMotion = prefersReducedMotion();
  const barJobs = displayMode === "debug" ? jobs : jobs.filter((job) => job.handedOff !== true);
  const runningJobs = barJobs.filter((j) => j.status === "running");
  const visibleEntries: Array<{ job: JobView; fading: boolean }> = [];
  const localStartedById = new Map<JobId, number>();
  let nextTransition: number | undefined;

  for (const job of barJobs) {
    if (job.status === "running") {
      fallbackEndedAtRef.current.delete(job.id);
      localStartedById.set(job.id, anchorJobStartedAt(startAnchorsRef.current, job, currentNow));
      visibleEntries.push({ job, fading: false });
      continue;
    }
    let endedAt = job.endedAt;
    if (endedAt === undefined) {
      endedAt = fallbackEndedAtRef.current.get(job.id);
      if (endedAt === undefined) {
        endedAt = currentNow;
        fallbackEndedAtRef.current.set(job.id, endedAt);
      }
    }
    const phase = endedJobPhase(job, currentNow, endedAt, reducedMotion);
    if (phase === "gone") continue;
    const holdMs = job.status === "succeeded" ? SUCCEEDED_HOLD_MS : FAILED_HOLD_MS;
    const fadeMs = reducedMotion ? 0 : JOB_FADE_MS;
    const transitionAt = phase === "holding" ? endedAt + holdMs : endedAt + holdMs + fadeMs;
    if (nextTransition === undefined || transitionAt < nextTransition) {
      nextTransition = transitionAt;
    }
    visibleEntries.push({ job, fading: phase === "fading" });
  }

  // Keep elapsed timer updating every second while there are running jobs
  useEffect(() => {
    if (runningJobs.length === 0) return;
    const interval = setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => clearInterval(interval);
  }, [runningJobs.length]);

  useEffect(() => {
    if (nextTransition === undefined) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, nextTransition - Date.now()) + 1);
    return () => clearTimeout(timer);
  }, [nextTransition]);

  // Keep recent anchors across bot switches, only pruning stale entries once the cache grows.
  useEffect(() => {
    const anchors = startAnchorsRef.current;
    if (anchors.size <= 128) return;
    const activeIds = new Set(jobs.map((j) => j.id));
    for (const id of anchors.keys()) {
      if (!activeIds.has(id)) {
        anchors.delete(id);
        if (anchors.size <= 128) break;
      }
    }
  }, [jobs]);

  const selectedJob = jobs.find((j) => j.id === selectedJobId) ?? null;
  const selectedElapsed = selectedJob === null
    ? ""
    : formatElapsed(
        jobElapsedSeconds(
          selectedJob,
          currentNow,
          localStartedById.get(selectedJob.id) ??
            (selectedJob.endedAt !== undefined
              ? selectedJob.startedAt
              : anchorJobStartedAt(startAnchorsRef.current, selectedJob, currentNow)),
          fallbackEndedAtRef.current.get(selectedJob.id),
        ),
      );
  const logLines = countLogLines(logContent);
  const stickToEndRef = useRef(true);

  useEffect(() => {
    setCommandExpanded(true);
  }, [selectedJobId]);

  // Fetch log tail and refresh every 2s while selected job is running
  useEffect(() => {
    if (!selectedJobId) {
      setLogContent("");
      setLogError(undefined);
      return;
    }

    let active = true;

    const fetchLog = async () => {
      try {
        const text = await api.getJobLog(selectedJobId, JOB_LOG_TAIL_LINES);
        if (active) {
          setLogContent(text);
          setLogError(undefined);
        }
      } catch (err: unknown) {
        if (active) {
          setLogContent("");
          setLogError(err instanceof Error ? `获取日志失败: ${err.message}` : "获取日志失败");
        }
      } finally {
        if (active) {
          setLoadingLog(false);
        }
      }
    };

    setLoadingLog(true);
    fetchLog();

    const isRunning = selectedJob?.status === "running";
    if (!isRunning) return () => { active = false; };

    const interval = setInterval(fetchLog, 2000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [selectedJobId, selectedJob?.status]);

  // Following the end of the log is only right while the reader is already there; once they
  // scroll up to read something, the 2s refresh must not drag them back down.
  useEffect(() => {
    const body = logBodyRef.current;
    if (body === null) return;
    const onScroll = (): void => {
      stickToEndRef.current = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
    };
    body.addEventListener("scroll", onScroll, { passive: true });
    return () => body.removeEventListener("scroll", onScroll);
  }, [selectedJobId]);

  useEffect(() => {
    if (selectedJobId && stickToEndRef.current && logEndRef.current) {
      logEndRef.current.scrollIntoView({ behavior: "smooth" });
    }
  }, [logContent, selectedJobId]);

  const handleConfirmStop = async (job: JobView) => {
    const ok = await confirm({
      title: "停止任务",
      description: `确定要停止任务「${job.title}」吗？停止后不可恢复。`,
      confirmLabel: "停止任务",
      cancelLabel: "取消",
      danger: true,
    });
    if (!ok) return;
    setStopping((prev) => new Set(prev).add(job.id));
    onStopJob(job.id).catch((err: unknown) => {
      toast.error(err instanceof Error ? `停止失败: ${err.message}` : "停止失败，请重试");
      setStopping((prev) => {
        const next = new Set(prev);
        next.delete(job.id);
        return next;
      });
    });
  };

  if (visibleEntries.length === 0 && selectedJob === null) return null;

  // Eight jobs stacked over the composer pushed the chat out of view.
  const foldable = visibleEntries.length > JOB_BAR_FOLD_AT;
  const shownEntries = foldable && !expanded ? visibleEntries.slice(0, JOB_BAR_FOLDED_SHOWN) : visibleEntries;

  return (
    <>
      <div className="job-bar-wrapper">
        <div className={`job-bar${foldable && expanded ? " is-expanded" : ""}`} aria-label="后台任务列表">
          {shownEntries.map(({ job, fading }) => {
            const running = job.status === "running";
            const localStartedAt = localStartedById.get(job.id) ?? job.startedAt;
            // The activity line's clock (1分05秒), not the debug view's 65.0s: the chip is owner-facing.
            const elapsed = formatElapsed(jobElapsedSeconds(job, currentNow, localStartedAt));
            const status = job.status === "succeeded" ? "已完成" : job.status === "failed" ? "失败" : job.status === "cancelled" ? "已取消" : "状态未知";
            const fullCommand =
              displayMode === "debug" && job.kind === "shell" && job.command !== undefined && job.command.trim() !== ""
                ? job.command
                : undefined;
            const head = (
              <>
                <div className="job-chip-head">
                  <span className="job-chip-spinner" aria-hidden="true">
                    {running ? <Spinner size={14} /> : "✓"}
                  </span>
                  <span className="job-chip-title">{jobDisplayTitle(job)}</span>
                </div>
                {fullCommand !== undefined && job.handedOff === true && (
                  <span className="job-chip-tag">自动转后台</span>
                )}
                <span className="job-chip-elapsed">
                  {running ? (stopping.has(job.id) ? "正在停止" : elapsed) : status}
                </span>
                {running && (
                  <IconButton
                    icon={X}
                    label={`停止任务: ${jobDisplayTitle(job)}`}
                    title="停止任务"
                    size="sm"
                    className="job-chip-stop"
                    disabled={stopping.has(job.id)}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleConfirmStop(job);
                    }}
                  />
                )}
              </>
            );
            return (
              <div
                key={job.id}
                className={`job-chip is-clickable${fullCommand !== undefined ? " has-command" : ""}${fading ? " is-fading" : ""}`}
                onClick={() => setSelectedJobId(job.id)}
                role="button"
                tabIndex={0}
                aria-label={`查看任务: ${jobDisplayTitle(job)}，${running ? `已运行 ${elapsed}` : status}`}
                title="点击查看任务详情"
              >
                {fullCommand === undefined ? (
                  head
                ) : (
                  <>
                    <div className="job-chip-top">{head}</div>
                    <code className="job-chip-command">{fullCommand}</code>
                  </>
                )}
              </div>
            );
          })}
        </div>
        {foldable && (
          <button
            type="button"
            className="job-chip is-clickable job-bar-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
          >
            {expanded ? (
              <>收起<ChevronUp size={14} aria-hidden="true" /></>
            ) : (
              <>还有 {visibleEntries.length - JOB_BAR_FOLDED_SHOWN} 个后台任务<ChevronDown size={14} aria-hidden="true" /></>
            )}
          </button>
        )}
      </div>

      {selectedJob && (
        <Modal
          open={!!selectedJob}
          onClose={() => setSelectedJobId(null)}
          title={
            <JobModalTitle
              job={selectedJob}
              commandExpanded={commandExpanded}
              onToggleCommand={() => setCommandExpanded((expanded) => !expanded)}
            />
          }
          description={`ID: ${selectedJob.id} · 类型: ${
            selectedJob.kind === "agent" ? "子任务" : "命令"
          }${selectedJob.machine ? ` · 在 ${selectedJob.machine} 上` : ""} · 状态: ${
            selectedJob.status === "running"
              ? stopping.has(selectedJob.id)
                ? "正在停止"
                : "运行中"
              : "已结束"
          }${selectedJob.progress ? ` · ${selectedJob.progress}` : ""} · 已运行 ${selectedElapsed}${
            selectedJob.usage !== undefined ? ` · 用量 ${formatJobUsage(selectedJob.usage)}` : ""
          }`}
          size="lg"
          footer={
            <div className="job-modal-footer">
              <div className="job-modal-footer-left">
                {selectedJob.status === "running" && (
                  <span className="job-modal-live-indicator">
                    <Spinner size={12} />
                    <span>每 2 秒自动刷新</span>
                  </span>
                )}
                {logLines > 0 && <span className="job-modal-line-count">最后 {String(logLines)} 行</span>}
              </div>
              <div className="job-modal-footer-right">
                {selectedJob.status === "running" && (
                  <Button
                    variant="danger"
                    size="sm"
                    disabled={stopping.has(selectedJob.id)}
                    onClick={() => handleConfirmStop(selectedJob)}
                  >
                    {stopping.has(selectedJob.id) ? "停止中" : "停止任务"}
                  </Button>
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setSelectedJobId(null)}
                >
                  关闭
                </Button>
              </div>
            </div>
          }
        >
          <div className="job-log-body" ref={logBodyRef}>
            {loadingLog && logContent === "" && logError === undefined ? (
              <div className="job-log-loading">
                <Spinner size={16} />
                <span>正在加载日志…</span>
              </div>
            ) : logContent === "" ? (
              <div className="job-log-empty">{logError ?? emptyLogText(selectedJob)}</div>
            ) : (
              <pre className="job-log-pre">
                <code>{logContent}</code>
                <div ref={logEndRef} />
              </pre>
            )}
          </div>
        </Modal>
      )}
    </>
  );
};
