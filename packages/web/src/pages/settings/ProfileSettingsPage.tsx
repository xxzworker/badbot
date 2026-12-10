import React, { useEffect, useState } from "react";
import { RotateCcw } from "lucide-react";
import { useAuth } from "../../auth/AuthContext.js";
import {
  Avatar,
  Badge,
  Button,
  SettingsGroup,
  SettingsHeader,
  SettingsRow,
  TextInput,
  useToast,
} from "../../ui/index.js";
import { AVATARS } from "./SettingsShared.js";

function getFirstGrapheme(text: string): string {
  if (typeof Intl !== "undefined" && "Segmenter" in Intl) {
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    const iterator = segmenter.segment(text)[Symbol.iterator]();
    const first = iterator.next();
    return first.done ? "" : first.value.segment;
  }
  return Array.from(text)[0] ?? "";
}

function formatJoinDate(epochMs?: number): string | null {
  if (!epochMs) return null;
  const date = new Date(epochMs);
  if (Number.isNaN(date.getTime())) return null;
  return `${date.getFullYear()}年${date.getMonth() + 1}月`;
}

export const ProfileSettingsPage: React.FC = () => {
  const { profile, updateProfile } = useAuth();
  const toast = useToast();
  const [displayName, setDisplayName] = useState("");
  const [avatar, setAvatar] = useState<string | null>(null);
  const [customInput, setCustomInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!profile) return;
    setDisplayName(profile.displayName);
    setAvatar(profile.avatar);
    if (profile.avatar && !AVATARS.includes(profile.avatar)) {
      setCustomInput(profile.avatar);
    } else {
      setCustomInput("");
    }
  }, [profile?.displayName, profile?.avatar]);

  const initialDisplayName = profile?.displayName ?? "";
  const initialAvatar = profile?.avatar ?? null;

  const isDirty =
    displayName.trim() !== initialDisplayName.trim() ||
    avatar !== initialAvatar;

  const handleReset = () => {
    if (!profile) return;
    setDisplayName(profile.displayName);
    setAvatar(profile.avatar);
    if (profile.avatar && !AVATARS.includes(profile.avatar)) {
      setCustomInput(profile.avatar);
    } else {
      setCustomInput("");
    }
    setError(null);
  };

  const save = async (event?: React.FormEvent) => {
    if (event) event.preventDefault();
    if (!displayName.trim()) {
      setError("请输入管理员昵称");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await updateProfile({
        displayName: displayName.trim(),
        avatar,
      });
      toast.success("个人资料已保存");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "保存失败，请重试");
    } finally {
      setSaving(false);
    }
  };

  const handleFormKeyDown = (event: React.KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      if (isDirty && !saving) {
        void save();
      }
    }
  };

  const joinDate = formatJoinDate(profile?.createdAt);
  const initialChar = (displayName || "管").trim().slice(0, 1).toUpperCase();

  return (
    <div className="settings-content" onKeyDown={handleFormKeyDown}>
      <SettingsHeader title="个人资料" />

      {/* Profile Hero Card */}
      <div className="settings-profile-card">
        <div className="settings-profile-card__avatar">
          <Avatar
            emoji={avatar ?? undefined}
            name={displayName || "管理员"}
            size={56}
          />
        </div>
        <div className="settings-profile-card__info">
          <div className="settings-profile-card__name-row">
            <span className="settings-profile-card__name">
              {displayName.trim() || "管理员"}
            </span>
            <Badge tone="accent">
              {profile?.passwordless ? "免密账户" : "管理员"}
            </Badge>
          </div>
          {joinDate && (
            <div className="settings-profile-card__meta">
              <span>加入于 {joinDate}</span>
            </div>
          )}
        </div>
        {avatar !== null && (
          <div className="settings-profile-card__action">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setAvatar(null)}
              title="清除表情头像，恢复为名字首字母"
            >
              恢复首字母
            </Button>
          </div>
        )}
      </div>

      <form onSubmit={save}>
        <SettingsGroup title="基础资料">
          <SettingsRow
            label="管理员昵称"
            htmlFor="profile-display-name"
          >
            <div className="settings-input-column">
              <TextInput
                id="profile-display-name"
                value={displayName}
                onChange={(event) => {
                  setDisplayName(event.target.value);
                  if (error) setError(null);
                }}
                placeholder="例如：管理员"
                autoComplete="name"
              />
            </div>
          </SettingsRow>

          <SettingsRow
            label="头像"
            stacked
          >
            <div className="settings-avatar-picker-group">
              <div className="settings-avatar-picker" aria-label="选择头像">
                {/* Initial text avatar button */}
                <button
                  type="button"
                  className={`settings-avatar-option settings-avatar-option--initial${avatar === null ? " is-selected" : ""}`}
                  aria-label="使用首字母文字头像"
                  aria-pressed={avatar === null}
                  onClick={() => setAvatar(null)}
                  title="使用名字首字母作为文字头像"
                >
                  <span className="settings-avatar-initial-text">{initialChar}</span>
                </button>

                {/* Preset emojis */}
                {AVATARS.map((option) => (
                  <button
                    key={option}
                    type="button"
                    className={`settings-avatar-option${avatar === option ? " is-selected" : ""}`}
                    aria-label={`选择头像 ${option}`}
                    aria-pressed={avatar === option}
                    onClick={() => setAvatar(option)}
                  >
                    {option}
                  </button>
                ))}
              </div>

              {/* Custom emoji input row */}
              <div className="settings-avatar-custom-row">
                <div className="settings-avatar-custom-field">
                  <TextInput
                    className="settings-avatar-custom-input"
                    value={customInput}
                    onChange={(event) => {
                      const val = event.target.value;
                      setCustomInput(val);
                      const trimmed = val.trim();
                      if (trimmed) {
                        const first = getFirstGrapheme(trimmed);
                        if (first) setAvatar(first);
                      }
                    }}
                    placeholder="粘贴或输入 Emoji"
                    maxLength={8}
                  />
                  {avatar && !AVATARS.includes(avatar) && (
                    <span className="settings-avatar-custom-current">
                      当前使用：<strong>{avatar}</strong>
                    </span>
                  )}
                </div>
              </div>
            </div>
          </SettingsRow>
        </SettingsGroup>

        {error && (
          <p className="settings-inline-error settings-form-error" role="alert">
            {error}
          </p>
        )}

        <div className="settings-form-actions">
          {isDirty && (
            <Button
              type="button"
              variant="secondary"
              icon={RotateCcw}
              onClick={handleReset}
              disabled={saving}
            >
              放弃修改
            </Button>
          )}
          <Button
            type="submit"
            variant="primary"
            loading={saving}
            disabled={!isDirty}
          >
            {saving ? "保存中…" : isDirty ? "保存资料" : "已是最新"}
          </Button>
        </div>
      </form>
    </div>
  );
};
