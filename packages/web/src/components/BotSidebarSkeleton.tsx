import React from "react";

/**
 * First-paint rows for the chat list. A cold start used to draw the "no conversations yet" empty
 * state until the bots arrived, which reads as "you have nothing" instead of "still loading"; these
 * three quiet bars keep the real row rhythm so nothing jumps when the list lands.
 */
export const BotSidebarSkeleton: React.FC = () => (
  <div className="rail-skeleton" role="status" aria-busy="true" aria-label="正在加载对话列表">
    {[0, 1, 2].map((index) => (
      <div key={index} className="rail-skeleton-row" aria-hidden="true">
        <span className="rail-skeleton-avatar" />
        <span className="rail-skeleton-text">
          <span className="rail-skeleton-line" />
          <span className="rail-skeleton-line is-short" />
        </span>
      </div>
    ))}
  </div>
);
