import React, { useEffect, useState } from "react";
import { ShieldAlert, Check, X, Clock } from "lucide-react";
import type { ApprovalAnswer, ApprovalItem } from "../types.js";
import { Button } from "../ui/index.js";
import { useCardResponse } from "../hooks/useCardResponse.js";

interface ApprovalCardProps {
  item: ApprovalItem;
  onRespond: (approvalId: string, decision: ApprovalAnswer) => Promise<void>;
  onDismiss?: ((approvalId: string) => void) | undefined;
}

export const ApprovalCard: React.FC<ApprovalCardProps> = ({ item, onRespond, onDismiss }) => {
  const isResolved = !!item.resolvedDecision;
  const [isFading, setIsFading] = useState(false);
  const response = useCardResponse(item.approvalId);
  const respond = (decision: ApprovalAnswer) => {
    void response.run(() => onRespond(item.approvalId, decision));
  };

  useEffect(() => {
    if (!isResolved || !onDismiss) return;

    const elapsed = item.resolvedAt ? Date.now() - item.resolvedAt : 0;
    const fadeDelay = Math.max(0, 3500 - elapsed);
    const dismissDelay = Math.max(0, 4000 - elapsed);

    const fadeTimer = setTimeout(() => {
      setIsFading(true);
    }, fadeDelay);

    const dismissTimer = setTimeout(() => {
      onDismiss(item.approvalId);
    }, dismissDelay);

    return () => {
      clearTimeout(fadeTimer);
      clearTimeout(dismissTimer);
    };
  }, [isResolved, item.approvalId, item.resolvedAt, onDismiss]);

  if (isResolved) {
    const decisionText =
      item.resolvedDecision === "allow"
        ? "已允许"
        : item.resolvedDecision === "deny"
        ? "已拒绝"
        : "已过期";

    const isAllow = item.resolvedDecision === "allow";
    const isDeny = item.resolvedDecision === "deny";

    return (
      <div
        className={`approval-card is-resolved ${
          isAllow ? "is-allow" : isDeny ? "is-deny" : "is-timeout"
        } ${isFading ? "is-fading" : ""}`}
        role="status"
        aria-live="polite"
      >
        <div className="approval-resolved-single-line">
          {isAllow ? (
            <Check size={14} className="approval-icon is-allow" aria-hidden="true" />
          ) : isDeny ? (
            <X size={14} className="approval-icon is-deny" aria-hidden="true" />
          ) : (
            <Clock size={14} className="approval-icon is-timeout" aria-hidden="true" />
          )}
          <span className="approval-resolved-text">{decisionText}</span>
          <code className="approval-resolved-cmd" title={item.command}>
            {item.command}
          </code>
          {onDismiss && (
            <button
              type="button"
              className="approval-dismiss-btn"
              onClick={() => onDismiss(item.approvalId)}
              aria-label="关闭提示"
            >
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="approval-card" role="alert" aria-live="assertive" aria-busy={response.pending}>
      <div className="approval-header">
        <ShieldAlert size={16} className="approval-icon" aria-hidden="true" />
        <span className="approval-title">需要你确认</span>
      </div>

      <div className="approval-reason">
        <span className="approval-label">原因：</span>
        <span>{item.reason}</span>
      </div>

      <pre className="approval-command">
        <code>{item.command}</code>
      </pre>

      <div className="approval-actions">
        <Button
          variant="primary"
          size="sm"
          disabled={response.pending || response.accepted}
          onClick={() => respond("allow")}
          aria-label="允许执行该命令"
        >
          允许
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={response.pending || response.accepted}
          onClick={() => respond("deny")}
          aria-label="拒绝执行该命令"
        >
          拒绝
        </Button>
        {item.allowChat && (
          <Button
            variant="ghost"
            size="sm"
            disabled={response.pending || response.accepted}
            onClick={() => respond("allow-chat")}
            aria-label="允许，并且这个对话里不再询问"
          >
            此对话不再询问
          </Button>
        )}
      </div>
      {response.pending && <p role="status">正在提交…</p>}
      {response.error && <p role="alert">{response.error}</p>}
    </div>
  );
};
