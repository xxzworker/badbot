import React, { useEffect, useState } from "react";
import type { BotActivity, TurnState } from "@pibot/protocol";
import { BotAvatar } from "./BotAvatar.js";

interface AvatarRingProps {
  avatar?: string | null | undefined;
  state?: TurnState | undefined;
  activity?: BotActivity | null | undefined;
  size?: "sm" | "md" | "lg";
  className?: string;
  gazeScope?: string | undefined;
}

export const AvatarRing: React.FC<AvatarRingProps> = ({
  avatar,
  state,
  activity,
  size = "md",
  className = "",
  gazeScope,
}) => {
  const kind =
    activity?.kind ?? (state === "waiting_approval" ? "waiting_approval" : null);
  const waiting = kind === "waiting_approval" || kind === "waiting_input" || kind === "waiting_bot";

  let ringClass = "ring-idle";
  if (kind === "thinking" || kind === "received") ringClass = "ring-thinking";
  else if (kind === "tool") ringClass = "ring-tool";
  else if (kind === "replying") ringClass = "ring-replying";
  else if (waiting) ringClass = "ring-waiting-approval";
  else if (kind === "compacting") ringClass = "ring-compacting";

  return (
    <div
      className={`avatar-ring-wrapper size-${size} ${ringClass} ${className}`}
      aria-label={activity ? `状态: ${activity.label}` : undefined}
    >
      <div className="avatar-ring-glow" aria-hidden="true" />
      <div className="avatar-ring-border" aria-hidden="true">
        {kind === "tool" && <span className="ring-spinning-arc" />}
        {kind === "compacting" && <span className="ring-dashed-track" />}
        {waiting && <span className="ring-amber-dot" />}
      </div>
      <div className="avatar-emoji-content">
        <BotAvatar avatar={avatar} state={state} activity={activity} gazeScope={gazeScope} />
      </div>
    </div>
  );
};

export const ActivityTimer: React.FC<{ since: number; label: string }> = ({ since, label }) => {
  const [elapsed, setElapsed] = useState(() =>
    Math.max(0, Math.floor((Date.now() - since) / 1000))
  );

  useEffect(() => {
    setElapsed(Math.max(0, Math.floor((Date.now() - since) / 1000)));
    const interval = setInterval(() => {
      setElapsed(Math.max(0, Math.floor((Date.now() - since) / 1000)));
    }, 1000);
    return () => clearInterval(interval);
  }, [since]);

  return (
    <span className="activity-timer-text" title={label}>
      {label} · {elapsed}s
    </span>
  );
};
