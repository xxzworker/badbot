import React, { useMemo, useState } from "react";
import { Brain } from "lucide-react";
import { cx } from "../ui/index.js";

interface ThinkingStepProps {
  text: string;
  /** still streaming: no reply text yet and no tools running */
  isThinking: boolean;
}

/** Debug view only: the model's reasoning, shown as the first step of a reply. */
export const ThinkingStep: React.FC<ThinkingStepProps> = ({ text, isThinking }) => {
  const [userToggled, setUserToggled] = useState(false);
  // Collapsed by default, even while the model reasons: a row that opens itself pushes everything
  // below it down on every step. The header keeps the newest line instead, so it reads as a feed.
  const [expanded, setExpanded] = useState(false);

  const preview = useMemo(() => {
    const lines = text.split("\n").filter((line) => line.trim() !== "");
    const last = (lines[lines.length - 1] ?? "").trim();
    // "做。", "执行。"这类一行两个字的过程话贴在标题后面只是噪音。
    if (last.length < 8) return "";
    return last.length > 90 ? `${last.slice(0, 90)}…` : last;
  }, [text]);

  return (
    <div className="process-disclosure-wrapper is-debug is-thinking">
      <div className="process-header-bar">
        {/* Same shape as a debug tool row (icon, text, nothing on the far right) so the feed keeps
            one left edge; the whole row toggles. */}
        <button
          type="button"
          className={cx("process-disclosure-header", isThinking && "is-running")}
          onClick={() => {
            setUserToggled(true);
            setExpanded((open) => !open);
          }}
          aria-expanded={expanded}
          aria-label="展开或折叠思考内容"
        >
          <div className="process-header-left">
            <Brain size={12} className="process-thinking-icon" aria-hidden="true" />
            <span className="process-header-title">{isThinking ? "正在思考…" : "思考"}</span>
            {!expanded && preview !== "" && (
              <span className="process-header-preview">{preview}</span>
            )}
          </div>
        </button>
      </div>
      {expanded && <div className="process-timeline-list thinking-text">{text}</div>}
    </div>
  );
};
