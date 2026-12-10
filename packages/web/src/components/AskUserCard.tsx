import React, { useState } from "react";
import type { AskItem } from "../types.js";
import { Button } from "../ui/index.js";
import { useCardResponse } from "../hooks/useCardResponse.js";

interface AskUserCardProps {
  item: AskItem;
  onRespond: (askId: string, answer: string) => Promise<void>;
}

export const AskUserCard: React.FC<AskUserCardProps> = ({ item, onRespond }) => {
  const [picked, setPicked] = useState<string | null>(null);
  const response = useCardResponse(item.askId);

  const respond = async (answer: string) => {
    if (picked !== null) return;
    if (await response.run(() => onRespond(item.askId, answer))) setPicked(answer);
  };

  return (
    <div className="ask-card" role="group" aria-label={item.question} aria-busy={response.pending}>
      <p className="ask-question">{item.question}</p>
      {picked === null ? (
        <div className="ask-options">
          {item.options.map((option, index) => (
            <Button key={option} variant="secondary" size="sm" block disabled={response.pending} onClick={() => void respond(option)}>
              {/* A/B/C/D badge: labelled options let a reply name one. */}
              <span aria-hidden="true" style={{ color: "var(--muted)", marginRight: 6, fontWeight: 600 }}>
                {String.fromCharCode(65 + index)}
              </span>
              {option}
            </Button>
          ))}
        </div>
      ) : (
        <p className="ask-question" role="status">
          已选：{picked}
        </p>
      )}
      {response.pending && <p role="status">正在提交…</p>}
      {response.error && <p role="alert">{response.error}</p>}
    </div>
  );
};
