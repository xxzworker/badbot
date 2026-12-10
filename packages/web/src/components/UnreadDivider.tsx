import React from "react";

/** Thin soft-blue rule with a single 「新」 centred: where new messages start after scrolling up. */
export const UnreadDivider: React.FC = () => (
  <div className="unread-divider" role="separator" aria-label="以下为新消息">
    <span className="unread-divider-line" aria-hidden="true" />
    <span className="unread-divider-label">新</span>
    <span className="unread-divider-line" aria-hidden="true" />
  </div>
);
