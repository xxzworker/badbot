import React, { useEffect, useMemo, useState } from "react";
import type { ToolCallView } from "@pibot/protocol";
import {
  CheckCircle2,
  AlertCircle,
  ChevronDown,
  Check,
  X,
  Ban,
  Globe,
  ExternalLink,
  Terminal,
  FileText,
  FileEdit,
  FilePlus,
  Search,
  Bookmark,
  Clock,
  Bot,
  Cpu,
  Wrench,
  Copy,
} from "lucide-react";
import {
  formatDuration,
} from "../utils/format.js";
import {
  formatToolGroupSummary,
  getRunningToolLabel,
  parseToolCallDetails,
  type ToolCategory,
} from "../utils/toolLabels.js";
import { Spinner, cx } from "../ui/index.js";
import { copyText } from "../utils/clipboard.js";

interface ToolCallGroupProps {
  tools: ToolCallView[];
  defaultExpanded?: boolean | undefined;
  isStreaming?: boolean | undefined;
  isDebug?: boolean | undefined;
}

interface ParsedLink {
  title: string;
  url: string;
}

function parseMarkdownLinks(output: string): ParsedLink[] {
  const links: ParsedLink[] = [];
  const regex = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(output)) !== null) {
    if (match[1] && match[2]) {
      links.push({ title: match[1], url: match[2] });
    }
  }
  return links;
}

function renderCategoryIcon(category: ToolCategory): React.ReactElement {
  switch (category) {
    case "bash":
      return <Terminal size={12} className="tool-category-icon is-bash" aria-hidden="true" />;
    case "read":
      return <FileText size={12} className="tool-category-icon is-read" aria-hidden="true" />;
    case "edit":
      return <FileEdit size={12} className="tool-category-icon is-edit" aria-hidden="true" />;
    case "write":
      return <FilePlus size={12} className="tool-category-icon is-write" aria-hidden="true" />;
    case "search":
      return <Search size={12} className="tool-category-icon is-search" aria-hidden="true" />;
    case "browser":
      return <Globe size={12} className="tool-category-icon is-browser" aria-hidden="true" />;
    case "memory":
      return <Bookmark size={12} className="tool-category-icon is-memory" aria-hidden="true" />;
    case "schedule":
      return <Clock size={12} className="tool-category-icon is-schedule" aria-hidden="true" />;
    case "subagent":
      return <Bot size={12} className="tool-category-icon is-subagent" aria-hidden="true" />;
    case "job":
      return <Cpu size={12} className="tool-category-icon is-job" aria-hidden="true" />;
    case "custom":
    default:
      return <Wrench size={12} className="tool-category-icon is-custom" aria-hidden="true" />;
  }
}

/** Debug row text: a shell command as `$ cmd`, anything else as `tool target`. */
export function debugStepLabel(name: string, category: ToolCategory, target: string | undefined): string {
  if (category === "bash" && target !== undefined && target !== "") return `$ ${target}`;
  return target !== undefined && target !== "" ? `${name} ${target}` : name;
}

/**
 * Formats tool output lines, adding syntax tinting for patch diffs.
 */
function renderFormattedOutput(output: string): React.ReactElement {
  const isDiff =
    output.includes("@@") ||
    (/^[-+]/m.test(output) && output.split("\n").some((l) => l.startsWith("+ ") || l.startsWith("- ")));

  if (!isDiff) {
    return <code>{output}</code>;
  }

  const lines = output.split("\n");
  return (
    <code className="diff-view">
      {lines.map((line, idx) => {
        let lineClass = "diff-line-ctx";
        if (line.startsWith("+") && !line.startsWith("+++")) {
          lineClass = "diff-line-add";
        } else if (line.startsWith("-") && !line.startsWith("---")) {
          lineClass = "diff-line-del";
        } else if (line.startsWith("@@")) {
          lineClass = "diff-line-chunk";
        }
        return (
          <span key={idx} className={lineClass}>
            {line}
            {idx < lines.length - 1 ? "\n" : ""}
          </span>
        );
      })}
    </code>
  );
}

export const ToolCallGroup: React.FC<ToolCallGroupProps> = ({
  tools,
  defaultExpanded,
  isStreaming,
  isDebug,
}) => {
  const [userToggled, setUserToggled] = useState(false);

  // In debug mode, expand by default so the developer immediately sees which tools ran
  // without having to click a collapsed "used N steps" accordion.
  const [expanded, setExpanded] = useState(defaultExpanded ?? (isDebug ? true : false));
  const [expandedOutputs, setExpandedOutputs] = useState<Record<string, boolean>>({});
  const [copiedOutputs, setCopiedOutputs] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!userToggled) {
      if (defaultExpanded !== undefined) {
        setExpanded(defaultExpanded);
      } else if (isDebug !== undefined) {
        setExpanded(isDebug);
      }
    }
  }, [defaultExpanded, isDebug, userToggled]);

  const isRunning = tools.some((t) => t.status === "running") || isStreaming;
  const runningTool = tools.find((t) => t.status === "running");
  // A running step's duration counts up, so a long command reads as working, not stuck.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (runningTool === undefined) return;
    const timer = window.setInterval(() => setTick((n) => n + 1), 1000);
    return () => window.clearInterval(timer);
  }, [runningTool]);
  const hasError = tools.some((t) => t.status === "error");

  const summaryTitle = useMemo(() => {
    // Debug mode names the tools themselves: a column of identical "工具执行 · 调用了 1 次"
    // rows said nothing about what actually ran.
    if (isDebug) {
      const names = tools.map((t) => t.name).join(" · ");
      return names === "" ? "工具执行" : names;
    }
    const summary = formatToolGroupSummary(tools);
    return `工具执行 · ${summary || `用了 ${tools.length} 步`}`;
  }, [tools, isDebug]);

  const toolsWithOutput = useMemo(() => tools.filter((t) => !!t.output), [tools]);

  if (tools.length === 0) {
    return null;
  }

  const minStarted = Math.min(...tools.map((t) => t.startedAt));
  const maxEnded = Math.max(...tools.map((t) => t.endedAt ?? Date.now()));
  const totalDuration = formatDuration(minStarted, maxEnded);

  const toggleOutput = (id: string) => {
    setExpandedOutputs((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleCopyOutput = (e: React.MouseEvent, id: string, text: string) => {
    e.stopPropagation();
    void copyText(text).then((copied) => {
      if (!copied) return;
      setCopiedOutputs((prev) => ({ ...prev, [id]: true }));
      setTimeout(() => {
        setCopiedOutputs((prev) => ({ ...prev, [id]: false }));
      }, 2000);
    });
  };

  const handleToggle = () => {
    setUserToggled(true);
    setExpanded((prev) => !prev);
  };

  // When collapsed and not in debug mode, show compact shimmer row while running
  if (!expanded && isRunning && !isDebug) {
    return (
      <div className="process-disclosure-wrapper">
        <button
          type="button"
          className="process-shimmer-row is-clickable"
          onClick={() => {
            setUserToggled(true);
            setExpanded(true);
          }}
          aria-label="展开查看正在处理的工具步骤"
        >
          <span className="process-shimmer-dot" aria-hidden="true" />
          <span className="process-shimmer-text">
            {runningTool ? getRunningToolLabel(runningTool) : "正在处理"}
          </span>
          <span className="process-shimmer-hint">查看步骤</span>
        </button>
      </div>
    );
  }

  // Debug is one feed of steps: no group header, every tool is its own row and clicking the row
  // opens its output, instead of a header that opens a row that opens output.
  const flat = isDebug === true;

  return (
    <div className={cx("process-disclosure-wrapper", isDebug && "is-debug")}>
      {!flat && (
      <div className="process-header-bar">
        <button
          type="button"
          className={cx("process-disclosure-header", isRunning && "is-running")}
          onClick={handleToggle}
          aria-expanded={expanded}
          aria-label="展开或折叠工具调用步骤"
        >
          <div className="process-header-left">
            {isRunning ? (
              <span className="process-running-spinner">
                <Spinner size={14} />
              </span>
            ) : hasError ? (
              <AlertCircle size={14} className="process-error-icon" aria-hidden="true" />
            ) : (
              <CheckCircle2 size={14} className="process-check-icon" aria-hidden="true" />
            )}

            <span className="process-header-title">
              {isRunning
                ? runningTool
                  ? getRunningToolLabel(runningTool)
                  : "正在处理"
                : summaryTitle}
            </span>

            {isRunning && (
              <span className="process-running-badge">
                <span className="process-pulse-dot" />
                <span>运行中</span>
              </span>
            )}
            {hasError && <span className="process-error-tag">出现异常</span>}

            {!expanded && isDebug && tools.length > 0 && (
              <span className="process-header-chips" aria-hidden="true">
                {(isRunning && runningTool !== null && runningTool !== undefined
                  ? [runningTool]
                  : tools.slice(0, 3)
                ).map((t) => {
                  const details = parseToolCallDetails(t);
                  return (
                    <span key={t.id} className="process-header-chip" title={t.summary || details.verb}>
                      {renderCategoryIcon(details.category)}
                      <span className="process-chip-verb">{details.categoryLabel}</span>
                      {details.target && <span className="process-chip-target">{details.target}</span>}
                    </span>
                  );
                })}
                {!isRunning && tools.length > 3 && (
                  <span className="process-header-chip is-more">+{tools.length - 3}</span>
                )}
              </span>
            )}
          </div>

          <div className="process-header-right">
            {totalDuration && <span className="process-duration">{totalDuration}</span>}
            <ChevronDown
              size={14}
              className={cx("process-chevron", expanded && "is-open")}
              aria-hidden="true"
            />
          </div>
        </button>
      </div>
      )}

      {(expanded || flat) && (
        <div className="process-timeline-list" role="region" aria-label="工具调用步骤详情">
          {tools.map((t) => {
            const hasOutput = !!t.output;
            const isOutputOpen = expandedOutputs[t.id] ?? false;
            const duration = formatDuration(t.startedAt, t.endedAt);
            const details = parseToolCallDetails(t);
            const intent = !isDebug ? t.intent?.trim() : undefined;
            const hasIntent = intent !== undefined && intent !== "";
            const parsedLinks = t.name === "web_search" && t.output ? parseMarkdownLinks(t.output) : [];
            const isRunningThis = t.status === "running";

            return (
              <div
                key={t.id}
                className={cx(
                  "process-timeline-item",
                  isRunningThis && "is-running",
                  t.status === "error" && "is-error"
                )}
              >
                <div className="process-timeline-node">
                  {t.status === "ok" ? (
                    <span className="timeline-status-badge is-ok" title="执行成功">
                      <Check size={12} className="timeline-status is-ok" aria-hidden="true" />
                    </span>
                  ) : t.status === "error" ? (
                    <span className="timeline-status-badge is-error" title="执行失败">
                      <X size={12} className="timeline-status is-error" aria-hidden="true" />
                    </span>
                  ) : t.status === "cancelled" ? (
                    <span className="timeline-status-badge is-cancelled" title="已取消">
                      <Ban size={12} className="timeline-status is-cancelled" aria-hidden="true" />
                    </span>
                  ) : (
                    <span className="timeline-status-badge is-running" title="正在执行">
                      <Spinner size={12} />
                    </span>
                  )}
                </div>

                <div className="process-timeline-content">
                  <div
                    className={cx("process-step-header", hasOutput && "is-clickable")}
                    onClick={() => hasOutput && toggleOutput(t.id)}
                    role={hasOutput ? "button" : undefined}
                    tabIndex={hasOutput ? 0 : undefined}
                    onKeyDown={(e) => {
                      if (hasOutput && (e.key === "Enter" || e.key === " ")) {
                        e.preventDefault();
                        toggleOutput(t.id);
                      }
                    }}
                    aria-expanded={hasOutput ? isOutputOpen : undefined}
                  >
                    {isDebug ? (
                      // What ran, verbatim: "终端 · 运行命令" in front of a command said it twice.
                      <div className="process-step-left">
                        <code className="process-step-cmd" title={t.summary}>
                          {debugStepLabel(t.name, details.category, details.target)}
                        </code>
                        {duration && <span className="process-step-duration">{duration}</span>}
                        {hasOutput && (
                          <ChevronDown
                            size={12}
                            className={cx("process-output-chevron", isOutputOpen && "is-open")}
                            aria-hidden="true"
                          />
                        )}
                      </div>
                    ) : (
                    <>
                    <div className="process-step-left">
                      <span className={cx("process-category-badge", `is-${details.category}`)}>
                        {renderCategoryIcon(details.category)}
                        <span>{details.categoryLabel}</span>
                      </span>
                      <span className="process-step-verb">{hasIntent ? intent : details.verb}</span>
                      {!hasIntent && details.target && (
                        <code className="process-target-code" title={details.target}>
                          {details.target}
                        </code>
                      )}
                    </div>

                    <div className="process-step-right">
                      {duration && <span className="process-step-duration">{duration}</span>}
                      {hasOutput && (
                        <span className="process-output-toggle-badge">
                          <span>{isOutputOpen ? "收起" : "输出"}</span>
                          <ChevronDown
                            size={12}
                            className={cx("process-output-chevron", isOutputOpen && "is-open")}
                            aria-hidden="true"
                          />
                        </span>
                      )}
                    </div>
                    </>
                    )}
                  </div>

                  {hasOutput && isOutputOpen && (
                    <div className="process-output-container">
                      {parsedLinks.length > 0 && (
                        <div className="process-web-links">
                          <div className="process-links-title">
                            <Globe size={13} aria-hidden="true" />
                            <span>检索结果参考链接</span>
                          </div>
                          <ul className="process-links-list">
                            {parsedLinks.map((link, idx) => (
                              <li key={idx} className="process-link-item">
                                <a
                                  href={link.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="process-external-link"
                                >
                                  <span>{link.title}</span>
                                  <ExternalLink size={12} aria-hidden="true" />
                                </a>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                      <div className="process-output-card">
                        <div className="process-output-header">
                          <div className="process-output-info">
                            <span className="process-output-title">执行输出</span>
                            <span className="process-output-lines">
                              {t.output!.split("\n").length} 行
                            </span>
                          </div>
                          <button
                            type="button"
                            className="process-output-copy-btn"
                            onClick={(e) => handleCopyOutput(e, t.id, t.output!)}
                            aria-label="复制输出"
                          >
                            {copiedOutputs[t.id] ? (
                              <>
                                <Check size={12} className="copy-icon is-ok" aria-hidden="true" />
                                <span>已复制</span>
                              </>
                            ) : (
                              <>
                                <Copy size={12} className="copy-icon" aria-hidden="true" />
                                <span>复制</span>
                              </>
                            )}
                          </button>
                        </div>
                        <pre className="process-output-box">
                          {renderFormattedOutput(t.output!)}
                        </pre>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
