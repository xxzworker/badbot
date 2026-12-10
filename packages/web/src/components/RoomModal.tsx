import React, { useEffect, useRef, useState } from "react";
import type { BotView, RoomConfigView } from "@pibot/protocol";
import { Check, Eraser, Shield, Users } from "lucide-react";
import {
  Button,
  Field,
  Modal,
  Select,
  TextArea,
  TextInput,
  useConfirm,
  useToast,
  cx,
} from "../ui/index.js";
import { BotAvatar, botAvatarOf } from "./BotAvatar.js";

export interface RoomModalProps {
  open: boolean;
  mode: "create" | "edit";
  initialRoom?: RoomConfigView | null | undefined;
  bots: BotView[];
  onClose: () => void;
  onSubmit: (data: {
    id?: string | undefined;
    name: string;
    avatar?: string | null | undefined;
    memberIds: string[];
    adminId: string;
    topic?: string | undefined;
  }) => Promise<void>;
  onResetRoom?: ((roomId: string) => Promise<void>) | undefined;
}

/** Name used when the field is left empty: the first members' names, like a chat app's untitled group. */
export function defaultRoomName(members: readonly BotView[]): string {
  const names = members.slice(0, 3).map((bot) => bot.name);
  return members.length > 3 ? `${names.join("、")}等` : names.join("、");
}

export const RoomModal: React.FC<RoomModalProps> = ({
  open,
  mode,
  initialRoom,
  bots,
  onClose,
  onSubmit,
  onResetRoom,
}) => {
  const [name, setName] = useState("");
  const [avatar, setAvatar] = useState("");
  const [selectedMemberIds, setSelectedMemberIds] = useState<string[]>([]);
  const [adminId, setAdminId] = useState<string>("");
  const [topic, setTopic] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const toast = useToast();
  const confirm = useConfirm();
  const initialized = useRef<string | null>(null);

  useEffect(() => {
    if (!open) {
      initialized.current = null;
      return;
    }
    const key = `${mode}:${initialRoom?.id ?? ""}`;
    if (initialized.current === key) return;
    initialized.current = key;
    if (mode === "edit" && initialRoom) {
      setName(initialRoom.name || "");
      setAvatar(initialRoom.avatar || "");
      setSelectedMemberIds([...initialRoom.memberIds]);
      setAdminId(initialRoom.adminId || initialRoom.memberIds[0] || "");
      setTopic(initialRoom.topic);
    } else {
      // Default creation state
      setName("");
      setAvatar("");
      const defaultMembers = bots.slice(0, 3).map((b) => b.id);
      setSelectedMemberIds(defaultMembers);
      setAdminId(defaultMembers[0] || bots[0]?.id || "");
      setTopic("");
    }
    setMoreOpen(mode === "edit");
    setErrors({});
  }, [open, mode, initialRoom, bots]);

  const toggleMember = (botId: string) => {
    setSelectedMemberIds((prev) => {
      let next: string[];
      if (prev.includes(botId)) {
        next = prev.filter((id) => id !== botId);
      } else {
        if (prev.length >= 8) {
          toast.error("群聊最多支持选择 8 个成员");
          return prev;
        }
        next = [...prev, botId];
      }

      // If removed bot was admin, pick the first of remaining
      if (!next.includes(adminId)) {
        setAdminId(next[0] || "");
      }
      return next;
    });
  };

  const selectedBots = bots.filter((b) => selectedMemberIds.includes(b.id));
  const adminBot = selectedBots.find((b) => b.id === adminId);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const newErrors: Record<string, string> = {};

    const finalName = name.trim() || defaultRoomName(selectedBots);

    if (selectedMemberIds.length < 2) {
      newErrors.members = "请至少选择 2 个成员";
    } else if (selectedMemberIds.length > 8) {
      newErrors.members = "群聊成员最多不可超过 8 个";
    }

    if (!adminId || !selectedMemberIds.includes(adminId)) {
      newErrors.admin = "请从已选成员中选择一位群管理员";
    }

    if (Object.keys(newErrors).length > 0) {
      setErrors(newErrors);
      if (newErrors.admin) setMoreOpen(true);
      return;
    }

    setSubmitting(true);
    try {
      // Generate clean room id if creating
      const generatedId =
        mode === "create"
          ? `room-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
          : initialRoom?.id;

      await onSubmit({
        id: generatedId,
        name: finalName,
        avatar: avatar.trim() || null,
        memberIds: selectedMemberIds,
        adminId,
        topic: topic.trim(),
      });
      onClose();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "保存群聊失败");
    } finally {
      setSubmitting(false);
    }
  };

  const resetRoom = async () => {
    if (!initialRoom || !onResetRoom) return;
    const ok = await confirm({
      title: "清空群聊记录？",
      description: "当前群聊记录会移入归档，以后仍可搜索到。",
      confirmLabel: "清空",
      danger: true,
    });
    if (ok) await onResetRoom(initialRoom.id);
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={
        <div className="room-modal-header-title">
          <Users size={18} aria-hidden="true" />
          <span>{mode === "create" ? "新建群聊" : "编辑群聊"}</span>
        </div>
      }
      description="每条新消息大家都会收到，有话说的才回复"
      size="sm"
      className="room-modal"
      footer={
        <div className="room-modal-footer">
          <Button variant="secondary" size="sm" onClick={onClose} disabled={submitting}>
            取消
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={handleSubmit}
            loading={submitting}
          >
            {mode === "create" ? "创建群聊" : "保存修改"}
          </Button>
        </div>
      }
    >
      <form onSubmit={handleSubmit} className="room-modal-form">
        <Field
          label={`成员 ${selectedMemberIds.length}/8`}
          hint="点选 2–8 个助手"
          error={errors.members}
        >
          {() => (
            <div className="room-modal-members-grid" role="group" aria-label="群聊成员多选">
              {bots.map((bot) => {
                const checked = selectedMemberIds.includes(bot.id);
                return (
                  <button
                    key={bot.id}
                    type="button"
                    className={cx("room-member-tile", checked && "is-selected")}
                    onClick={() => toggleMember(bot.id)}
                    role="checkbox"
                    aria-checked={checked}
                    title={bot.name}
                  >
                    <span className="room-member-tile-avatar">
                      {/* Same avatar as the sidebar and the messages: the bot's mascot when it has none. */}
                      <BotAvatar avatar={botAvatarOf(bot)} />
                    </span>
                    <span className="room-member-tile-name">{bot.name}</span>
                    {checked && (
                      <span className="room-member-tile-check" aria-hidden="true">
                        <Check size={11} strokeWidth={3} />
                      </span>
                    )}
                    {checked && bot.id === adminId && (
                      <span className="room-member-tile-admin" title="管理员">
                        <Shield size={10} aria-hidden="true" />
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </Field>

        <details
          className="room-modal-more"
          open={moreOpen}
          onToggle={(e) => setMoreOpen((e.currentTarget as HTMLDetailsElement).open)}
        >
          <summary className="room-modal-more-summary">
            <span>名称、管理员与规则</span>
            <span className="room-modal-more-preview">
              {(name.trim() || defaultRoomName(selectedBots) || "群聊") +
                (adminBot ? ` · 管理员 ${adminBot.name}` : "")}
            </span>
          </summary>
          <div className="room-modal-more-body">
        <div className="room-modal-row-top">
          <div className="room-modal-name-col">
            <Field label="群聊名称">
              {(id, describedBy) => (
                <TextInput
                  id={id}
                  aria-describedby={describedBy}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={defaultRoomName(selectedBots) || "群聊"}
                />
              )}
            </Field>
          </div>

          <div className="room-modal-avatar-col">
            <Field label="头像">
              {(id, describedBy) => (
                <TextInput
                  id={id}
                  aria-describedby={describedBy}
                  value={avatar}
                  onChange={(e) => setAvatar(e.target.value)}
                  placeholder="🚀"
                  maxLength={4}
                />
              )}
            </Field>
          </div>
        </div>

        <Field
          label="群管理员"
          hint="@所有人 时首先发言"
          error={errors.admin}
        >
          {(id, describedBy) => (
            <Select
              id={id}
              aria-describedby={describedBy}
              value={adminId}
              onChange={(e) => {
                setAdminId(e.target.value);
                if (errors.admin) setErrors((prev) => ({ ...prev, admin: "" }));
              }}
              disabled={selectedMemberIds.length === 0}
            >
              {selectedBots.map((bot) => (
                <option key={bot.id} value={bot.id}>
                  {bot.name}
                </option>
              ))}
            </Select>
          )}
        </Field>

        <Field label="主题与规则（可选）">
          {(id, describedBy) => (
            <TextArea
              id={id}
              aria-describedby={describedBy}
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              placeholder="所有成员都会读到，例如：前后端联调"
              rows={2}
            />
          )}
        </Field>

          </div>
        </details>

        {mode === "edit" && initialRoom && onResetRoom && (
          <div className="settings-danger-zone">
            <div>
              <h2>清空群聊记录</h2>
              <p>当前群聊记录会移入归档，以后仍可搜索到。</p>
            </div>
            <Button variant="danger" size="sm" icon={Eraser} onClick={() => void resetRoom()}>
              清空
            </Button>
          </div>
        )}
      </form>
    </Modal>
  );
};
