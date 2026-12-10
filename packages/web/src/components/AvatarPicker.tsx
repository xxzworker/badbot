import React from "react";
import { BotAvatar, MASCOT_IDS, mascotAvatar, mascotColor, mascotOf } from "./BotAvatar.js";

export const AVATAR_COLORS = [
  ["#111827", "曜石黑"], ["#8d5b38", "咖啡棕"], ["#e11d48", "活力绯红"],
  ["#ea580c", "落日暖橙"], ["#da9832", "琥珀金"], ["#16a34a", "翠竹清绿"],
  ["#0d9488", "青碧薄荷"], ["#2563eb", "星空蔚蓝"], ["#7c3aed", "电光紫罗兰"],
  ["#db2777", "浆果蔷薇"], ["#64748b", "高级岩灰"],
] as const;

const SHAPE_NAMES: Record<(typeof MASCOT_IDS)[number], string> = {
  hex: "六边形", boost: "软圆方", turbo: "圆形", nerd: "眼镜方", ink: "墨滴", mint: "胶囊",
  star: "星芒", grape: "宽豆", peach: "爱心", giggle: "笑眯", mochi: "麻薯", dizzy: "晕圈",
  pout: "嘟嘴", triangle: "三角饭团", cloud: "浮云", clover: "幸运草", prism: "晶石",
  shield: "守护盾", flower: "雏菊", spark: "齿轮星",
};

export function AvatarPicker({ avatar, onChange, emojis = false }: {
  avatar: string | null;
  onChange: (avatar: string) => void;
  emojis?: boolean;
}) {
  const shape = mascotOf(avatar);
  const color = mascotColor(avatar) ?? "#da9832";
  return (
    <div className="avatar-customizer">
      <div className="settings-avatar-picker" role="group" aria-label="选择头像外形">
        {MASCOT_IDS.map((id) => (
          <button type="button" key={id} className={`settings-avatar-option${shape === id ? " is-selected" : ""}`}
            aria-label={`选择头像 ${SHAPE_NAMES[id]}`} aria-pressed={shape === id}
            onClick={() => onChange(mascotAvatar(id, color))}>
            <BotAvatar avatar={mascotAvatar(id, color)} animated={false} />
          </button>
        ))}
        {emojis && ["🧠", "🌱", "🦉", "☕", "🚀", "🎨", "📚"].map((emoji) => (
          <button type="button" key={emoji} className={`settings-avatar-option${avatar === emoji ? " is-selected" : ""}`}
            aria-label={`选择头像 ${emoji}`} aria-pressed={avatar === emoji} onClick={() => onChange(emoji)}>{emoji}</button>
        ))}
      </div>
      <div className="avatar-colors" role="group" aria-label="选择头像颜色">
        {AVATAR_COLORS.map(([hex, label]) => (
          <button type="button" key={hex} className={`avatar-color${shape && color === hex ? " is-selected" : ""}`}
            style={{ backgroundColor: hex }} aria-label={label} aria-pressed={!!shape && color === hex}
            onClick={() => onChange(mascotAvatar(shape ?? "hex", hex))} />
        ))}
        <label className="avatar-custom-color" title="自定义颜色">+
          <input type="color" aria-label="自定义颜色" value={color} onChange={(event) => onChange(mascotAvatar(shape ?? "hex", event.target.value))} />
        </label>
      </div>
    </div>
  );
}
