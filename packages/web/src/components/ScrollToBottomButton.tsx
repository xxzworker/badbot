import React from "react";
import { ArrowDown } from "lucide-react";

interface ScrollToBottomButtonProps {
  unreadCount?: number;
  onClick: () => void;
}

export const ScrollToBottomButton: React.FC<ScrollToBottomButtonProps> = ({
  unreadCount = 0,
  onClick,
}) => {
  const label = unreadCount > 0 ? `回到底部 (${unreadCount} 条新消息)` : "回到底部";

  return (
    <button
      type="button"
      className="chat-scroll-bottom-btn"
      onClick={onClick}
      aria-label={label}
      title={label}
    >
      <ArrowDown size={16} strokeWidth={2.2} aria-hidden="true" />
      {unreadCount > 0 && (
        <span className="chat-scroll-bottom-badge" aria-hidden="true">
          {unreadCount > 99 ? "99+" : unreadCount}
        </span>
      )}
    </button>
  );
};
