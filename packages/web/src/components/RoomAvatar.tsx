import React from "react";
import type { BotActivity, BotView, RoomView, TurnState } from "@pibot/protocol";
import { getPeerGradient, getPeerInitial } from "../utils/peerAvatar.js";
import { cx } from "../ui/index.js";
import { BotAvatar, botAvatarOf, mascotOf } from "./BotAvatar.js";

type RoomMember = Pick<BotView, "id" | "name" | "avatar">;

interface RoomAvatarProps {
  room: Pick<RoomView, "id" | "name" | "avatar">;
  /** The room's member bots; without a picked room avatar, up to three of them form the avatar. */
  members?: readonly RoomMember[];
  size?: number;
  className?: string;
}

export interface PeerAvatarProps {
  id?: string | undefined;
  name: string;
  avatar?: string | null | undefined;
  size?: number;
  className?: string;
}

export const PeerAvatar: React.FC<PeerAvatarProps> = ({
  id,
  name,
  avatar,
  size = 44,
  className = "",
}) => {
  if (avatar && avatar.trim() !== "" && !avatar.startsWith("mascot:") && avatar !== "🤖") {
    const isImage = avatar.startsWith("http://") || avatar.startsWith("https://") || avatar.startsWith("data:");
    if (isImage) {
      return (
        <img
          src={avatar}
          alt={name}
          className={cx("room-peer-avatar", "is-img", className)}
          style={{ width: size, height: size, borderRadius: "50%", objectFit: "cover", flexShrink: 0 }}
        />
      );
    }
    return (
      <div
        className={cx("room-peer-avatar", "is-emoji", className)}
        style={{
          width: size,
          height: size,
          borderRadius: "50%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          fontSize: Math.round(size * 0.55),
          flexShrink: 0,
          backgroundColor: "var(--surface-sunken, #f4f4f5)",
        }}
        aria-hidden="true"
      >
        <span>{avatar}</span>
      </div>
    );
  }

  const gradient = getPeerGradient(name || id || "?");
  const initial = getPeerInitial(name || id || "?");

  return (
    <div
      className={cx("room-peer-avatar", "is-gradient", className)}
      style={{
        width: size,
        height: size,
        borderRadius: "50%",
        background: `linear-gradient(135deg, ${gradient.top}, ${gradient.bottom})`,
        color: "#ffffff",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        fontSize: Math.round(size * 0.44),
        fontWeight: 700,
        userSelect: "none",
        flexShrink: 0,
        boxShadow: "0 1px 3px rgba(0, 0, 0, 0.12)",
      }}
      aria-hidden="true"
    >
      <span>{initial}</span>
    </div>
  );
};

/**
 * A bot in the Telegram style: its own mascot (which looks at the pointer while `gazeScope`, e.g.
 * the chat row, is hovered); a picked emoji or image keeps the round PeerAvatar.
 */
export const BotPeerAvatar: React.FC<
  PeerAvatarProps & {
    gazeScope?: string | undefined;
    state?: TurnState | undefined;
    activity?: BotActivity | null | undefined;
  }
> = ({ gazeScope, state, activity, ...peer
}) => {
  const avatar = botAvatarOf(peer);
  if (mascotOf(avatar) === null) return <PeerAvatar {...peer} />;
  const size = peer.size ?? 44;
  return (
    <span
      className={cx("room-peer-avatar", "is-mascot", peer.className)}
      style={{ width: size, height: size, fontSize: size / 1.3 }}
    >
      <BotAvatar avatar={avatar} state={state} activity={activity} gazeScope={gazeScope} />
    </span>
  );
};

/** The room's member bots, in member order, skipping any that no longer exist. */
export function roomMembers(room: Pick<RoomView, "memberIds">, bots: readonly BotView[]): BotView[] {
  return room.memberIds.flatMap((id) => bots.find((bot) => bot.id === id) ?? []);
}

export const RoomAvatar: React.FC<RoomAvatarProps> = ({
  room,
  members = [],
  size = 44,
  className = "",
}) => {
  if (room.avatar || members.length < 2) {
    return <PeerAvatar id={room.id} name={room.name} avatar={room.avatar} size={size} className={className} />;
  }
  // A small cluster of the members themselves: one on top, two overlapping below.
  const shown = members.slice(0, 3);
  const memberSize = Math.round(size * 0.6);
  return (
    <span
      className={cx("room-avatar-cluster", `is-${shown.length}`, className)}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {shown.map((member) => (
        <BotPeerAvatar key={member.id} id={member.id} name={member.name} avatar={member.avatar} size={memberSize} />
      ))}
    </span>
  );
};
