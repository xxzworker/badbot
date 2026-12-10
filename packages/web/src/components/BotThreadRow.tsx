import React from "react";
import type { BotView } from "@pibot/protocol";
import { cx } from "../ui/index.js";
import type { BotThread } from "../utils/botThread.js";
import { BotAvatar, botAvatarOf } from "./BotAvatar.js";

export interface BotThreadRowProps {
  thread: BotThread;
  peerBot?: BotView;
  onOpen: () => void;
  measureRef?: (el: HTMLDivElement | null) => void;
  entering?: boolean;
}

export const BotThreadRow: React.FC<BotThreadRowProps> = ({
  thread,
  peerBot,
  onOpen,
  measureRef,
  entering = false,
}) => {
  const count = thread.items.length;
  const label = `${String(count)} 条消息往来：`;
  return (
    <div ref={measureRef} className={cx("bot-thread-wrap", entering && "is-entering")}>
      <button
        type="button"
        className="bot-thread-row"
        onClick={onOpen}
        aria-haspopup="dialog"
        aria-label={`${label}${thread.peerName}`}
      >
        <span className="bot-thread-count">{label}</span>
        <span className="bot-thread-avatar" aria-hidden="true">
          <BotAvatar avatar={botAvatarOf(peerBot)} animated={false} />
        </span>
        <span className="bot-thread-name">{thread.peerName}</span>
        {thread.pending === true && <span className="bot-thread-pending" aria-label="正在回复" />}
      </button>
    </div>
  );
};
