import React from "react";

/**
 * The chat's only polite live region. It carries one finished reply at a time, so a screen reader
 * hears "管家 回复了：…" once and the streaming text underneath is never read token by token.
 * role="status" already means aria-live="polite" + aria-atomic="true".
 */
export const LiveReplyRegion: React.FC<{ text: string }> = ({ text }) => (
  <div className="sr-only" role="status">
    {text}
  </div>
);
