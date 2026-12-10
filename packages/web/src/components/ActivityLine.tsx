import React from "react";
import type { BotActivity } from "@pibot/protocol";
import {
  ELAPSED_THRESHOLD_SEC,
  THINKING_ELAPSED_THRESHOLD_SEC,
  useActivityProgress,
} from "../utils/activityProgress.js";
import { BotAvatar, botAvatarOf } from "./BotAvatar.js";

interface ActivityLineProps {
  /** the working bot; its avatar is resolved here so a bot without a picked one keeps its own mascot */
  bot: { id: string; name?: string | undefined; avatar?: string | null | undefined } | null | undefined;
  /** what the bot is doing (presence label, no model call); null = typing dots only */
  text: string | null;
  /** restarts the elapsed clock when the conversation changes */
  runKey?: string | undefined;
  /** live bot activity, so the mascot thinks / trembles while it works */
  activity?: BotActivity | null | undefined;
}

/**
 * Bot mode's single status line at the foot of the stream: avatar + short label + dots.
 * Fixed height and a 700ms minimum per phrase so steps do not flicker or shift messages.
 */
export const ActivityLine: React.FC<ActivityLineProps> = ({ bot, text, runKey, activity }) => {
  const thinking = activity?.kind === "thinking";
  const progress = useActivityProgress(
    text,
    true,
    runKey ?? "",
    thinking ? THINKING_ELAPSED_THRESHOLD_SEC : ELAPSED_THRESHOLD_SEC,
  );
  // First paint: the hook has not committed a phrase yet, show the raw one instead of a blank.
  const shown = progress.text ?? text;
  return (
    <div className="activity-line" role="status" aria-live="polite" aria-label={shown ?? "对方正在输入"}>
      <span className="activity-line-avatar" aria-hidden="true">
        <BotAvatar avatar={botAvatarOf(bot)} activity={activity} />
      </span>
      {shown !== null && <span className="activity-line-text">{shown}</span>}
      {/* Label already reads as in-progress (正在…); a second animated ellipsis looks duplicated. */}
      {shown === null && (
        <span className="activity-line-dots" aria-hidden="true">
          <span className="typing-dot" />
          <span className="typing-dot" />
          <span className="typing-dot" />
        </span>
      )}
    </div>
  );
};
