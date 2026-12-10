import React, { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { BotConfigView } from "@pibot/protocol";
import { api } from "../api/index.js";
import { useNavigate } from "../router/index.js";
import { ROUTES } from "../router/routes.js";
import { deriveBotId } from "../utils/botSlug.js";
import { Button, Field, Modal, TextInput, useToast } from "../ui/index.js";
import { BotAvatar, MASCOT_IDS, botAvatarOf, mascotAvatar, mascotColor, mascotOf } from "./BotAvatar.js";
import { AVATAR_COLORS, AvatarPicker } from "./AvatarPicker.js";

/**
 * A fresh bot's starting look: a random shape and color, drawn from the ones no bot wears yet so
 * the new avatar stands apart. Taking the first unused palette entry always gave 曜石黑, because
 * the mascots' own default colors are not in the palette.
 */
export function newBotAvatar(
  bots: readonly { id: string; name: string; avatar?: string | null | undefined }[],
  random: () => number = Math.random,
): string {
  const pick = <T,>(items: readonly T[]): T => items[Math.min(items.length - 1, Math.floor(random() * items.length))]!;
  const avatars = bots.map(botAvatarOf);
  const usedShapes = new Set(avatars.map(mascotOf));
  const usedColors = new Set(avatars.map(mascotColor));
  const usedPairs = new Set(avatars.map((avatar) => `${mascotOf(avatar)}:${mascotColor(avatar)}`));
  const freeShapes = MASCOT_IDS.filter((id) => !usedShapes.has(id));
  const freeColors = AVATAR_COLORS.map(([hex]) => hex).filter((hex) => !usedColors.has(hex));
  const shape = pick(freeShapes.length > 0 ? freeShapes : MASCOT_IDS);
  const color = pick(freeColors.length > 0 ? freeColors : AVATAR_COLORS.map(([hex]) => hex));
  if (!usedPairs.has(`${shape}:${color}`)) return mascotAvatar(shape, color);
  const freePairs = MASCOT_IDS.flatMap((candidateShape) =>
    AVATAR_COLORS.map(([candidateColor]) => [candidateShape, candidateColor] as const)
  ).filter(([candidateShape, candidateColor]) => !usedPairs.has(`${candidateShape}:${candidateColor}`));
  if (freePairs.length === 0) return mascotAvatar(shape, color);
  const [freeShape, freeColor] = pick(freePairs);
  return mascotAvatar(freeShape, freeColor);
}
/** Used when the name is left empty; it can be renamed later. */
const DEFAULT_NAME = "新助手";

interface CreateBotDialogProps {
  open: boolean;
  onClose: () => void;
  /** Ids already taken, used to derive a unique id from the name. */
  existingIds: readonly string[];
  existingBots: readonly { id: string; name: string; avatar?: string | null | undefined }[];
  existingBotsReady?: boolean;
  onCreated?: ((bot: BotConfigView) => void) | undefined;
}

/**
 * The "新建助手" dialog. Opened in place from the sidebar or the bots settings page,
 * so it never stacks on top of another modal; on success it lands in the new bot's chat.
 */
export function CreateBotDialog({ open, onClose, existingIds, existingBots, existingBotsReady = true, onCreated }: CreateBotDialogProps) {
  const navigate = useNavigate();
  const toast = useToast();
  const [name, setName] = useState("");
  const [id, setId] = useState("");
  const [idEdited, setIdEdited] = useState(false);
  const [avatar, setAvatar] = useState(() => newBotAvatar(existingBots));
  const avatarEdited = useRef(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  // Start fresh each time it opens, preferring an unused shape and color.
  useEffect(() => {
    if (!open) return;
    setName("");
    setId("");
    setIdEdited(false);
    setShowAdvanced(false);
    setError(null);
    avatarEdited.current = false;
  }, [open]);

  // Drawn once per opening, once the bot list is in: a random draw on every list refresh would
  // make the preview jump while the owner looks at it.
  const avatarSeeded = useRef(false);
  useEffect(() => {
    if (!open) {
      avatarSeeded.current = false;
      return;
    }
    if (!existingBotsReady || avatarEdited.current || avatarSeeded.current) return;
    avatarSeeded.current = true;
    setAvatar(newBotAvatar(existingBots));
  }, [open, existingBotsReady, existingBots]);

  const handleNameChange = (value: string) => {
    setName(value);
    if (!idEdited) setId(deriveBotId(value, existingIds));
  };

  const create = async () => {
    if (!existingBotsReady || creating) return;
    const trimmed = name.trim() || DEFAULT_NAME;
    // Re-derive at submit: the id typed-ahead from the name can predate the bot list (a dialog
    // opened right after a reload), and then it names a bot that already exists.
    const botId = (idEdited ? id.trim().toLowerCase() : "") || deriveBotId(name.trim(), existingIds);
    if (!/^[a-z0-9-]{1,32}$/.test(botId)) {
      setError("助手 ID 必须是 1-32 位小写字母、数字或连字符");
      return;
    }
    setCreating(true);
    try {
      const created = await api.createBot({ id: botId, name: trimmed, avatar: avatar || null });
      onCreated?.(created);
      onClose();
      navigate(ROUTES.chat(created.id));
      toast.success("助手已创建");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "创建助手失败");
    } finally {
      setCreating(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="新建助手"
      size="sm"
      className="create-bot-dialog"
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" disabled={creating || !existingBotsReady} onClick={() => void create()}>
            创建助手
          </Button>
        </>
      }
    >
      <form
        className="settings-form-stack create-bot-dialog__form"
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <div className="create-bot-dialog__preview" aria-hidden="true">
          <BotAvatar avatar={avatar} />
        </div>
        <TextInput
          className="create-bot-dialog__name"
          value={name}
          onChange={(event) => handleNameChange(event.target.value)}
          placeholder="给你的助手起个名字"
          aria-label="助手名称"
          autoFocus
        />
        <AvatarPicker
          avatar={avatar}
          onChange={(value) => {
            avatarEdited.current = true;
            setAvatar(value);
          }}
        />
        <div className="machine-advanced-toggle">
          <button
            type="button"
            className="machine-advanced-btn"
            onClick={() => setShowAdvanced(!showAdvanced)}
            aria-expanded={showAdvanced}
          >
            {showAdvanced ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
            <span>高级</span>
          </button>
        </div>
        {showAdvanced && (
          <Field label="助手 ID" hint="小写字母、数字和连字符，最多 32 位。留空则根据名称自动生成。">
            {(fieldId, describedBy) => (
              <TextInput
                id={fieldId}
                value={id}
                onChange={(event) => {
                  setIdEdited(true);
                  setId(event.target.value.toLowerCase());
                }}
                aria-describedby={describedBy}
                placeholder="例如：bot-reviewer"
              />
            )}
          </Field>
        )}
        {error && (
          <p className="settings-inline-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}
