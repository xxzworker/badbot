import React, { useState } from "react";
import type { ToolCallView } from "@pibot/protocol";
import { FileCode, ChevronDown } from "lucide-react";
import { formatToolStatus } from "../utils/format.js";
import { formatProcessSummary, parseToolCallDetails } from "../utils/toolLabels.js";
import { Badge, cx } from "../ui/index.js";
import { FileCard } from "./FileCard.js";

interface ToolDeliverableProps {
  tools: ToolCallView[];
}

function contentOf(tool: ToolCallView): string | undefined {
  const candidate = tool as unknown as { args?: unknown; arguments?: unknown };
  const args = candidate.args ?? candidate.arguments;
  if (typeof args !== "object" || args === null || Array.isArray(args)) return undefined;
  const content = (args as { content?: unknown }).content;
  return typeof content === "string" ? content : undefined;
}

export const ToolDeliverable: React.FC<ToolDeliverableProps> = ({ tools }) => {
  const [expanded, setExpanded] = useState(false);

  if (tools.length === 0) return null;

  const allWrites = tools.every((t) => t.name === "write" || t.name === "write_file");
  const count = tools.length;
  const title = allWrites
    ? count === 1
      ? "写了 1 个文件"
      : `写了 ${count} 个文件`
    : count === 1
    ? "改了 1 个文件"
    : `改了 ${count} 个文件`;

  return (
    <div className="deliverable-group-wrapper">
      <button
        type="button"
        className="deliverable-disclosure-header"
        onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded}
        aria-label="展开或折叠文件修改列表"
      >
        <div className="deliverable-header-left">
          <FileCode size={14} className="deliverable-code-icon" aria-hidden="true" />
          <span className="deliverable-header-title">{title}</span>
        </div>
        <div className="deliverable-header-right">
          <ChevronDown
            size={14}
            className={cx("deliverable-chevron", expanded && "is-open")}
            aria-hidden="true"
          />
        </div>
      </button>

      {!expanded && (
        <div className="deliverable-file-cards">
          {tools.map((t) => {
            const details = parseToolCallDetails(t);
            const rawTarget = details.target || t.summary || "";
            const filename = rawTarget.split("/").pop()?.split("\\").pop() || "文件";
            const content = contentOf(t);
            const size = content === undefined ? undefined : new TextEncoder().encode(content).length;

            return (
              <FileCard
                key={t.id}
                className="telegram-file-card"
                onActivate={() => setExpanded(true)}
                name={filename}
                size={size}
                aria-label={`查看文件 ${filename}`}
              />
            );
          })}
        </div>
      )}

      {expanded && (
        <div className="deliverable-items-list" role="region" aria-label="修改的文件列表">
          {tools.map((t) => {
            const tone =
              t.status === "ok"
                ? "success"
                : t.status === "cancelled"
                ? "neutral"
                : t.status === "error"
                ? "danger"
                : "warning";

            return (
              <div key={t.id} className="deliverable-item-card">
                <div className="deliverable-item-header">
                  <span className="deliverable-item-summary">
                    {formatProcessSummary(t)}
                  </span>
                  <Badge tone={tone}>{formatToolStatus(t.status)}</Badge>
                </div>
                {t.output && (
                  <pre className="deliverable-diff">
                    <code>{t.output}</code>
                  </pre>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
