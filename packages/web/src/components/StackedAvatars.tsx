import React from "react";
import type { BotView } from "@pibot/protocol";
import type { Presence } from "../types.js";
import { cx } from "../ui/index.js";
import { BotAvatar, botAvatarOf } from "./BotAvatar.js";
import { isPresenceBusy, presenceToActivity, presenceToTurnState } from "../utils/presence.js";

interface StackedAvatarsProps {
  bots: Array<Pick<BotView, "id" | "name" | "avatar">>;
  max?: number;
  size?: number;
  className?: string;
  animated?: boolean;
  presence?: Presence | undefined;
}

export const StackedAvatars: React.FC<StackedAvatarsProps> = ({
  bots,
  max = 3,
  size = 26,
  className = "",
  animated = false,
  presence,
}) => {
  const displayed = bots.slice(0, max);
  const remaining = bots.length - displayed.length;
  const busy = presence !== undefined && isPresenceBusy(presence);
  const busyActivity = presence ? presenceToActivity(presence) : null;
  const busyState = presence ? presenceToTurnState(presence) : undefined;

  // bot-taste overlapping cutout rhythm (~30% overlap)
  const overlap = Math.max(6, Math.round(size * 0.3));

  return (
    <div
      className={cx("stacked-avatars-wrap", busy && "is-busy", className)}
      aria-label={`群聊成员头像: ${bots.map((b) => b.name).join("、")}`}
    >
      {displayed.map((bot, idx) => {
        const isBusyBot = busy && presence?.botId === bot.id;
        return (
          <div
            key={bot.id || idx}
            className="stacked-avatar-item"
            style={{
              width: size,
              height: size,
              zIndex: displayed.length - idx,
              marginLeft: idx === 0 ? 0 : -overlap,
            }}
          >
            <span
              className="stacked-avatar-emoji"
              style={{ width: size - 4, height: size - 4, fontSize: Math.round(size * 0.55) }}
              aria-hidden="true"
            >
              <BotAvatar
                avatar={botAvatarOf(bot)}
                animated={animated}
                state={isBusyBot ? busyState : undefined}
                activity={isBusyBot ? busyActivity : undefined}
              />
            </span>
          </div>
        );
      })}
      {remaining > 0 && (
        <div
          className="stacked-avatar-more"
          style={{
            width: size,
            height: size,
            marginLeft: -overlap,
            zIndex: 0,
            fontSize: Math.round(size * 0.38),
          }}
        >
          +{remaining}
        </div>
      )}
    </div>
  );
};
