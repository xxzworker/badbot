import React, { useMemo } from "react";
import type { Attachment, BotView } from "@pibot/protocol";
import { Button, Modal } from "../ui/index.js";
import type { BotThread, BotThreadItem, ThreadSpeaker } from "../utils/botThread.js";
import { BotAvatar, botAvatarOf } from "./BotAvatar.js";
import { MessageAttachments } from "./MessageAttachments.js";

export interface BotThreadModalProps {
  open: boolean;
  thread: BotThread | null;
  selfBot: BotView | null;
  peerBot?: BotView;
  onClose: () => void;
  onOpenLightbox: (url: string, urls?: string[]) => void;
  onOpenDocument?: ((attachment: Attachment) => void) | undefined;
}

function groupConsecutive(items: readonly BotThreadItem[]): BotThreadItem[][] {
  const groups: BotThreadItem[][] = [];
  for (const item of items) {
    const last = groups.at(-1);
    if (last !== undefined && last[0]?.speaker === item.speaker) last.push(item);
    else groups.push([item]);
  }
  return groups;
}

function Party({ bot, name }: { bot?: BotView; name: string }) {
  return (
    <span className="bot-thread-modal-party">
      <span className="bot-thread-avatar" aria-hidden="true">
        <BotAvatar avatar={botAvatarOf(bot)} animated={false} />
      </span>
      <span>{name}</span>
    </span>
  );
}

function BubbleGroup({
  speaker,
  items,
  onOpenLightbox,
  onOpenDocument,
}: {
  speaker: ThreadSpeaker;
  items: BotThreadItem[];
  onOpenLightbox: (url: string, urls?: string[]) => void;
  onOpenDocument?: ((attachment: Attachment) => void) | undefined;
}) {
  return (
    <div className={speaker === "self" ? "bot-thread-group is-self" : "bot-thread-group is-peer"}>
      <div className="bot-thread-bubbles">
        {items.map((item) => (
          <div key={item.id} className="bot-thread-bubble">
            {item.text}
            {item.attachments !== undefined && (
              <MessageAttachments
                attachments={item.attachments}
                onOpenLightbox={onOpenLightbox}
                onOpenDocument={onOpenDocument}
              />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

export const BotThreadModal: React.FC<BotThreadModalProps> = ({
  open,
  thread,
  selfBot,
  peerBot,
  onClose,
  onOpenLightbox,
  onOpenDocument,
}) => {
  const groups = useMemo(() => (thread === null ? [] : groupConsecutive(thread.items)), [thread]);
  const selfName = selfBot?.name ?? "我";
  const peerName = thread?.peerName ?? "";
  return (
    <Modal
      open={open && thread !== null}
      onClose={onClose}
      size="md"
      className="bot-thread-modal"
      title={
        <span className="bot-thread-modal-title">
          <Party {...(selfBot !== null ? { bot: selfBot } : {})} name={selfName} />
          <span className="bot-thread-modal-swap" aria-hidden="true">
            ⇄
          </span>
          <Party {...(peerBot !== undefined ? { bot: peerBot } : {})} name={peerName} />
        </span>
      }
      footer={
        <Button variant="secondary" onClick={onClose}>
          关闭聊天
        </Button>
      }
    >
      {groups.map((items, index) => {
        const speaker = items[0]?.speaker ?? "peer";
        return (
          <BubbleGroup
            key={`${speaker}-${String(index)}`}
            speaker={speaker}
            items={items}
            onOpenLightbox={onOpenLightbox}
            onOpenDocument={onOpenDocument}
          />
        );
      })}
    </Modal>
  );
};
