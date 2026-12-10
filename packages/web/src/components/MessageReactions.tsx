import React, { useEffect, useRef, useState } from "react";
import { REACTION_EMOJIS, type MessageReaction, type ReactionEmoji } from "@pibot/protocol";
import { cx } from "../ui/index.js";

/** The server only stores the fixed set, but old rows or a newer server may carry another emoji. */
export function isReactionEmoji(value: string): value is ReactionEmoji {
  return (REACTION_EMOJIS as readonly string[]).includes(value);
}

interface MessageReactionsProps {
  messageId: string;
  reactions: MessageReaction[] | undefined;
  onReact: (messageId: string, emoji: ReactionEmoji) => void;
  /** Off under the owner's own messages: only the bot's chips show there. */
  picker?: boolean;
}

/**
 * Chips under a message plus the "＋" picker. Clicking a chip cancels your own
 * reaction, clicking a picker emoji adds (or switches to) it; both go through the same request.
 */
export const MessageReactions: React.FC<MessageReactionsProps> = ({ messageId, reactions, onReact, picker = true }) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);

  const react = (emoji: ReactionEmoji) => {
    setOpen(false);
    onReact(messageId, emoji);
  };

  return (
    <div className="message-reactions" ref={rootRef}>
      {reactions?.map((reaction) => {
        const emoji = reaction.emoji;
        if (!isReactionEmoji(emoji)) return null;
        return (
          <button
            key={emoji}
            type="button"
            className={cx("reaction-chip", reaction.mine && "is-mine")}
            aria-label={`${reaction.mine ? "取消" : ""}表情回应 ${emoji}，${reaction.count} 个`}
            title={reaction.mine ? "再点一次取消" : "点一下回应"}
            onClick={() => react(emoji)}
          >
            <span className="reaction-emoji">{emoji}</span>
            <span className="reaction-count">{reaction.count}</span>
          </button>
        );
      })}
      {picker && (
        <div className="reaction-picker-anchor">
          <button
            type="button"
            className={cx("reaction-add", open && "is-open")}
            aria-label="添加表情回应"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
          >
            ＋
          </button>
          {open && (
            <div className="reaction-picker" role="menu" aria-label="选择表情回应">
              {REACTION_EMOJIS.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  role="menuitem"
                  className="reaction-option"
                  aria-label={`回应 ${emoji}`}
                  onClick={() => react(emoji)}
                >
                  {emoji}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
