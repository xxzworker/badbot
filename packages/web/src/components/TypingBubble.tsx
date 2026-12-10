import React from "react";

/** Grey chat bubble with three bouncing dots — the "对方正在输入" state. */
export const TypingBubble: React.FC = () => (
  <div className="assistant-bubble typing-bubble" role="status" aria-label="对方正在输入">
    <span className="typing-dot" aria-hidden="true" />
    <span className="typing-dot" aria-hidden="true" />
    <span className="typing-dot" aria-hidden="true" />
  </div>
);
