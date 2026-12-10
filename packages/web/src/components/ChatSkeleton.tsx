import React from "react";

/** Placeholder rows shown while a conversation loads, so the first paint is never the empty home. */
export const ChatSkeleton: React.FC = () => (
  <div className="chat-skeleton" role="status" aria-busy="true" aria-label="正在加载对话">
    <div className="chat-skeleton-row is-start">
      <span className="chat-skeleton-bubble" style={{ width: "46%" }} />
    </div>
    <div className="chat-skeleton-row is-end">
      <span className="chat-skeleton-bubble" style={{ width: "30%" }} />
    </div>
    <div className="chat-skeleton-row is-start">
      <span className="chat-skeleton-bubble" style={{ width: "62%" }} />
    </div>
  </div>
);
