import React from "react";

interface EarlierHistoryEdgeProps {
  loading: boolean;
  /** older messages exist */
  more: boolean;
}

/**
 * A quiet line at the top of the transcript while older messages load; the top of the conversation
 * says nothing, as in Telegram. Its height stays the same while older pages remain, so starting a
 * load does not push what the reader is looking at; it folds away once the first message is in.
 */
export const EarlierHistoryEdge: React.FC<EarlierHistoryEdgeProps> = ({ loading, more }) => (
  <div className={loading || more ? "history-edge" : "history-edge is-end"} role="status" aria-live="polite">
    {loading ? "正在加载更早消息…" : ""}
  </div>
);
