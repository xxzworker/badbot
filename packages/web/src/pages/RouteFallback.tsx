import React from "react";
import { useNavigate } from "../router/index.js";
import { Button, EmptyState } from "../ui/index.js";

export interface RouteFallbackProps {
  /** What went wrong, in one line: 这页不存在 / 这个对话不存在. */
  message: string;
}

/**
 * The chat column when the URL points at nothing. The list keeps its place, so the page still looks
 * like BadBot and the owner has one way out instead of a silent empty chat.
 */
export const RouteFallback: React.FC<RouteFallbackProps> = ({ message }) => {
  const navigate = useNavigate();
  return (
    <main className="chat-main" aria-label="页面提示">
      <div className="chat-empty-wrapper">
        <div className="chat-empty-center">
          <EmptyState
            compact
            title={message}
            action={
              <Button variant="secondary" onClick={() => navigate("/")}>
                回到对话列表
              </Button>
            }
          />
        </div>
      </div>
    </main>
  );
};
