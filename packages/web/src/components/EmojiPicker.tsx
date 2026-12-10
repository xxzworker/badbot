import React, { useEffect, useRef } from "react";

const EMOJIS = [
  "😊", "😂", "🤣", "😍", "🥰", "😘", "😎", "🤔",
  "😅", "😭", "😢", "😡", "😴", "🙄", "😉", "🥳",
  "👍", "👎", "👏", "🙏", "💪", "🤝", "👌", "🙌",
  "❤️", "🔥", "✨", "🎉", "💯", "✅", "❌", "⚠️",
];

interface EmojiPickerProps {
  onPick: (emoji: string) => void;
  onClose: () => void;
}

/** Grid of common emoji above the composer's smile button; closes on an outside press or Escape. */
export const EmojiPicker: React.FC<EmojiPickerProps> = ({ onPick, onClose }) => {
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onPress = (event: MouseEvent) => {
      const target = event.target as Node;
      // The smile button toggles the picker itself.
      if (rootRef.current?.parentElement?.contains(target)) return;
      onClose();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onPress);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPress);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  return (
    <div className="composer-emoji-picker" ref={rootRef} role="menu" aria-label="选择表情">
      {EMOJIS.map((emoji) => (
        <button
          key={emoji}
          type="button"
          role="menuitem"
          className="composer-emoji-option"
          // Keep the caret where it is: a press that focuses the button would take the box's focus
          // away and the next keystrokes would go nowhere.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onPick(emoji)}
        >
          {emoji}
        </button>
      ))}
    </div>
  );
};
