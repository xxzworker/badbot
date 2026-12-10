import React from "react";
import type { HandoverItem } from "../types.js";
import { Button } from "../ui/index.js";
import { useCardResponse } from "../hooks/useCardResponse.js";

interface HandoverCardProps {
  item: HandoverItem;
  onOpen: () => void;
  onRespond: (handoverId: string, decision: "returned" | "cancelled") => Promise<void>;
}

/** A browser helper waits for the owner to do one step on the browser screen. */
export const HandoverCard: React.FC<HandoverCardProps> = ({ item, onOpen, onRespond }) => {
  const response = useCardResponse(item.handoverId);
  const respond = (decision: "returned" | "cancelled") => {
    void response.run(() => onRespond(item.handoverId, decision));
  };
  return (
    <div className="secret-request-card" role="group" aria-label="需要你在浏览器里操作" aria-busy={response.pending}>
      <p className="secret-request-title">{item.instruction}</p>
      <p className="secret-request-reason">助手停在这一步，等你在浏览器里做完再交还。</p>
      <div className="secret-request-actions">
        <Button variant="primary" size="sm" onClick={onOpen}>打开浏览器</Button>
        <Button variant="secondary" size="sm" disabled={response.pending || response.accepted} onClick={() => respond("returned")}>弄好了</Button>
        <Button variant="secondary" size="sm" disabled={response.pending || response.accepted} onClick={() => respond("cancelled")}>不弄了</Button>
      </div>
      {response.pending && <p role="status">正在提交…</p>}
      {response.error && <p role="alert">{response.error}</p>}
    </div>
  );
};
