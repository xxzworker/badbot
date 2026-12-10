import React, { useEffect, useLayoutEffect, useRef, useState, useMemo, useCallback } from "react";
import { createPortal } from "react-dom";
import { uploadFileType, uploadTooLargeText, type Attachment, type BotView, type SkillView, type TurnState } from "@pibot/protocol";

interface MentionOption {
  id: string;
  name: string;
  avatar: string | null;
}
import { Plus, ArrowUp, Square, X, ImagePlus, Mic, FileText, Paperclip, SendHorizonal, Smile } from "lucide-react";
import { api } from "../api/index.js";
import { useOptionalAuth } from "../auth/AuthContext.js";
import { IconButton, Spinner, useToast, cx } from "../ui/index.js";
import { BotAvatar, botAvatarOf } from "./BotAvatar.js";
import { useWindowFileDrop, isImageFile, normalizeImageForUpload } from "./useWindowFileDrop.js";
import { filterSkills, skillInsertion, skillMenuAction, skillQueryOfDraft } from "./skillMenu.js";
import type { ConversationKey } from "../types.js";
import { loadDraft, loadDraftAttachments, saveDraft, saveDraftAttachments } from "../utils/drafts.js";
import { formatFileSize } from "./FileCard.js";
import { EmojiPicker } from "./EmojiPicker.js";
import { dropLift, liftFromComposer } from "../utils/sendFlight.js";
import { recorderErrorMessage, useRecorder } from "../hooks/useRecorder.js";
import { thumbnailUrl } from "../utils/thumbnail.js";

export interface DraftReference {
  key: ConversationKey;
  attachment: Attachment;
}

interface ChatInputProps {
  botId: string | null;
  botName?: string | undefined;
  botState: TurnState;
  placeholder?: string | undefined;
  roomMembers?: BotView[] | undefined;
  isRoom?: boolean | undefined;
  enterToSend?: boolean;
  modelSupportsImages?: boolean;
  editingText?: string | null;
  onClearEditingText?: () => void;
  onDraftChange: (key: ConversationKey, draft: string) => void;
  referenceAttachment?: DraftReference | null | undefined;
  onReferenceApplied?: (() => void) | undefined;
  /** An async send keeps its draft until acknowledgement; false or rejection leaves it retryable. */
  onSend: (text: string, attachments?: Attachment[]) => boolean | Promise<boolean>;
  onAbort: () => void;
}

const DESKTOP_MAX_TEXTAREA_HEIGHT = 216; // ~9 lines at 24px
const PHONE_MAX_TEXTAREA_HEIGHT = 160; // ~5 lines, and never more than 40% of what is on screen

/**
 * Height the box may grow to. A phone keyboard can leave less than half of the screen, where a 216px
 * box ate a third of the conversation; the desktop keeps its nine lines.
 */
function maxTextareaHeight(): number {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function" ||
    !window.matchMedia("(max-width: 600px)").matches
  ) {
    return DESKTOP_MAX_TEXTAREA_HEIGHT;
  }
  const viewport = window.visualViewport?.height ?? window.innerHeight;
  return Math.max(80, Math.min(PHONE_MAX_TEXTAREA_HEIGHT, Math.round(viewport * 0.4)));
}

let skillListPromise: Promise<SkillView[]> | null = null;

function loadSkillList(): Promise<SkillView[]> {
  if (skillListPromise === null) {
    skillListPromise = api
      .getSkills()
      .then((result) => result.skills)
      .catch((error: unknown) => {
        skillListPromise = null;
        throw error;
      });
  }
  return skillListPromise;
}

export const ChatInput: React.FC<ChatInputProps> = ({
  botId,
  botName,
  botState,
  placeholder,
  roomMembers,
  isRoom = false,
  enterToSend = true,
  modelSupportsImages = true,
  editingText,
  onClearEditingText,
  onDraftChange,
  referenceAttachment,
  onReferenceApplied,
  onSend,
  onAbort,
}) => {
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [pendingUploads, setPendingUploads] = useState(0);
  const isUploading = pendingUploads > 0;
  const [uploadError, setUploadError] = useState<string | null>(null);

  // Mention Picker state (for room @mentions)
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState("");
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionTriggerPos, setMentionTriggerPos] = useState<number | null>(null);
  const [skills, setSkills] = useState<SkillView[] | null>(null);
  const [skillIndex, setSkillIndex] = useState(0);
  const [skillDismissed, setSkillDismissed] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const mentionMenuRef = useRef<HTMLDivElement>(null);
  const skillMenuRef = useRef<HTMLDivElement>(null);
  const isComposingRef = useRef(false);
  const dictationEnabled = useOptionalAuth()?.dictation === true;
  const toast = useToast();

  const recorder = useRecorder({
    onTranscript: (transcript) => {
      const said = transcript.trim();
      if (said === "" || draftKey === null) return;
      const append = (prev: string): string => prev === "" ? said : `${prev}${prev.endsWith(" ") ? "" : " "}${said}`;
      if (draftKeyRef.current === draftKey) {
        setText((prev) => {
          const next = append(prev);
          queueDraft(next);
          return next;
        });
        textareaRef.current?.focus();
      } else {
        const next = append(loadDraft(draftKey));
        saveDraft(draftKey, next);
        onDraftChange(draftKey, next);
      }
    },
    onError: (error) => {
      toast.error(recorderErrorMessage(error));
    },
  });

  const draftKey: ConversationKey | null = botId === null ? null : isRoom ? `room:${botId}` : `bot:${botId}`;
  const draftKeyRef = useRef<ConversationKey | null>(draftKey);
  const pendingSends = useRef(new Set<ConversationKey | null>());
  const [sendingKeys, setSendingKeys] = useState(new Set<ConversationKey | null>());
  const isSending = sendingKeys.has(draftKey);
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingDraftRef = useRef<{ key: ConversationKey; text: string } | null>(null);

  // Attachments are a draft too: they stay with the conversation they were added to.
  const attachmentsRef = useRef<Attachment[]>([]);
  const keepAttachments = useCallback((key: ConversationKey | null, next: Attachment[]) => {
    if (key !== null) saveDraftAttachments(key, next);
    // The reader may have moved to another chat while an upload was finishing: the chip waits in
    // its own draft instead of surfacing in the chat now on screen.
    if (draftKeyRef.current !== key) return;
    attachmentsRef.current = next;
    setAttachments(next);
  }, []);

  const flushDraft = useCallback(() => {
    const pending = pendingDraftRef.current;
    if (pending === null) return;
    pendingDraftRef.current = null;
    if (draftTimerRef.current !== null) {
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    onDraftChange(pending.key, pending.text);
  }, [onDraftChange]);

  const queueDraft = useCallback(
    (nextText: string) => {
      if (draftKey === null) return;
      pendingDraftRef.current = { key: draftKey, text: nextText };
      saveDraft(draftKey, nextText);
      if (draftTimerRef.current !== null) clearTimeout(draftTimerRef.current);
      draftTimerRef.current = setTimeout(flushDraft, 250);
    },
    [draftKey, flushDraft],
  );

  const commitDraft = useCallback(
    (nextText: string) => {
      if (draftKey === null) return;
      pendingDraftRef.current = { key: draftKey, text: nextText };
      flushDraft();
      saveDraft(draftKey, nextText);
    },
    [draftKey, flushDraft],
  );

  const skillQuery = skillQueryOfDraft(text);
  const filteredSkills = useMemo(
    () => (skills === null || skillQuery === null ? [] : filterSkills(skills, skillQuery)),
    [skills, skillQuery],
  );
  const skillOpen = skillQuery !== null && !skillDismissed && filteredSkills.length > 0;

  useEffect(() => {
    if (skillQuery === null) {
      setSkillDismissed(false);
      return;
    }
    setSkillDismissed(false);
    setSkillIndex(0);
    void loadSkillList()
      .then(setSkills)
      .catch(() => setSkills([]));
  }, [skillQuery]);

  // Close mention and skill pickers when clicking outside or pressing Escape.
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (mentionOpen && mentionMenuRef.current && !mentionMenuRef.current.contains(e.target as Node)) {
        setMentionOpen(false);
      }
      if (skillOpen && skillMenuRef.current && !skillMenuRef.current.contains(e.target as Node)) {
        setSkillDismissed(true);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (mentionOpen) setMentionOpen(false);
        if (skillOpen) setSkillDismissed(true);
      }
    };
    if (mentionOpen || skillOpen) {
      document.addEventListener("mousedown", handleClickOutside);
      window.addEventListener("keydown", handleKeyDown);
    }
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [mentionOpen, skillOpen]);

  useEffect(() => {
    draftKeyRef.current = draftKey;
    if (draftKey === null) {
      setText("");
      attachmentsRef.current = [];
      setAttachments([]);
      return;
    }
    // Only on opening a conversation: storage is written on every keystroke, while the reducer's
    // copy (it feeds the chat list) lags 250 ms behind and must not overwrite what is being typed.
    setText(loadDraft(draftKey));
    const restored = loadDraftAttachments(draftKey);
    attachmentsRef.current = restored;
    setAttachments(restored);
    // Opening a chat on a phone pops the keyboard open by itself, which pushes the messages
    // off screen before the reader has asked to type. Only a pointer device gets the focus, and
    // never while a layer (settings) marks the chat inert: that focus would land behind it.
    if (window.matchMedia("(hover: hover)").matches && textareaRef.current?.closest("[inert]") === null) {
      textareaRef.current?.focus();
    }
  }, [draftKey]);

  useEffect(() => {
    const key = draftKey;
    return () => {
      if (pendingDraftRef.current?.key === key) flushDraft();
    };
  }, [draftKey, flushDraft]);

  useEffect(() => {
    if (referenceAttachment?.key !== draftKey || referenceAttachment.attachment.url === "") return;
    const next = attachmentsRef.current.some((item) => item.url === referenceAttachment.attachment.url)
      ? attachmentsRef.current
      : [...attachmentsRef.current, referenceAttachment.attachment];
    keepAttachments(draftKey, next);
    textareaRef.current?.focus();
    onReferenceApplied?.();
  }, [draftKey, keepAttachments, onReferenceApplied, referenceAttachment]);

  useEffect(() => {
    if (editingText !== undefined && editingText !== null) {
      setText(editingText);
      queueDraft(editingText);
      textareaRef.current?.focus();
      onClearEditingText?.();
    }
  }, [editingText, onClearEditingText, queueDraft]);

  // Long text gets the full width with the buttons on a row below. It stays that way until the box
  // is emptied: switching back as soon as the text fits again would make the layout flip while typing.
  const [multiline, setMultiline] = useState(false);

  // Where focus came from decides whether the box paints a ring: the keyboard has no pointer to show
  // where the caret landed, while a click already did. A ring on every press would read as an error
  // state on the field that is nearly always focused.
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  const keyboardIntentRef = useRef(false);
  useEffect(() => {
    const markKeyboard = () => {
      keyboardIntentRef.current = true;
    };
    const markPointer = () => {
      keyboardIntentRef.current = false;
    };
    window.addEventListener("keydown", markKeyboard, true);
    window.addEventListener("pointerdown", markPointer, true);
    return () => {
      window.removeEventListener("keydown", markKeyboard, true);
      window.removeEventListener("pointerdown", markPointer, true);
    };
  }, []);

  // The cap follows the visual viewport: opening the keyboard must not leave the box holding a
  // third of what is left without asking.
  const [textareaMax, setTextareaMax] = useState(DESKTOP_MAX_TEXTAREA_HEIGHT);
  useEffect(() => {
    const update = () => setTextareaMax(maxTextareaHeight());
    update();
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", update);
    window.addEventListener("resize", update);
    return () => {
      viewport?.removeEventListener("resize", update);
      window.removeEventListener("resize", update);
    };
  }, []);

  // Size the textarea to its content for every text change (typing, restored drafts, edits, send).
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (text === "") {
      // An empty box measures its placeholder, which wraps on a phone and opened it at two lines.
      el.style.height = "";
      el.style.overflowY = "hidden";
      setMultiline(false);
      return;
    }
    el.style.height = "auto";
    const next = Math.min(el.scrollHeight, textareaMax);
    el.style.height = `${next}px`;
    el.style.overflowY = el.scrollHeight > textareaMax ? "auto" : "hidden";
    if (!multiline && el.scrollHeight > parseFloat(getComputedStyle(el).minHeight) + 4) setMultiline(true);
  }, [text, multiline, textareaMax]);

  // @mention options: everyone first (each member gets a turn), then the members themselves.
  const filteredMembers = useMemo((): MentionOption[] => {
    if (!roomMembers || roomMembers.length === 0) return [];
    const options: MentionOption[] = [
      { id: "all", name: "所有人", avatar: "👥" },
      // The same avatar the sidebar and the messages show, not a shared fallback mascot.
      ...roomMembers.map((m) => ({ id: m.id, name: m.name, avatar: botAvatarOf(m) })),
    ];
    if (!mentionQuery) return options;
    const lower = mentionQuery.toLowerCase();
    return options.filter(
      (m) =>
        m.name.toLowerCase().includes(lower) ||
        m.id.toLowerCase().includes(lower)
    );
  }, [roomMembers, mentionQuery]);

  const selectMention = useCallback(
    (member: MentionOption) => {
      if (mentionTriggerPos === null) return;
      const pos = mentionTriggerPos;
      const before = text.slice(0, pos);
      const after = text.slice(textareaRef.current?.selectionStart ?? (pos + 1 + mentionQuery.length));
      const inserted = `@${member.name} `;
      const nextText = `${before}${inserted}${after}`;
      setText(nextText);
      queueDraft(nextText);
      setMentionOpen(false);
      setMentionTriggerPos(null);

      setTimeout(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          const nextCursor = before.length + inserted.length;
          el.setSelectionRange(nextCursor, nextCursor);
        }
      }, 0);
    },
    [mentionTriggerPos, text, mentionQuery.length, queueDraft]
  );

  /** Puts the emoji at the caret (or replaces the selection) and keeps the picker open for more. */
  const insertEmoji = useCallback(
    (emoji: string) => {
      const el = textareaRef.current;
      const start = el?.selectionStart ?? text.length;
      const end = el?.selectionEnd ?? text.length;
      const nextText = `${text.slice(0, start)}${emoji}${text.slice(end)}`;
      setText(nextText);
      queueDraft(nextText);
      setTimeout(() => {
        // No focus() here: on a phone it would pop the keyboard over the picker.
        textareaRef.current?.setSelectionRange(start + emoji.length, start + emoji.length);
      }, 0);
    },
    [text, queueDraft],
  );

  const closeEmoji = useCallback(() => {
    setEmojiOpen(false);
    // A phone put its keyboard away when the picker opened; focusing the box again would bring it back
    // over the picker, so only a pointer device gets the caret returned.
    if (window.matchMedia("(hover: hover)").matches) textareaRef.current?.focus();
  }, []);

  const selectSkill = useCallback(
    (skill: SkillView) => {
      const nextText = skillInsertion(skill.name);
      setText(nextText);
      queueDraft(nextText);
      setSkillDismissed(true);
      setMentionOpen(false);
      setTimeout(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(nextText.length, nextText.length);
        }
      }, 0);
    },
    [queueDraft],
  );

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const nextVal = e.target.value;
    const cursorPos = e.target.selectionStart;
    setText(nextVal);
    queueDraft(nextVal);
    setSkillDismissed(false);

    // Detect @mention trigger in room mode
    if (isRoom && roomMembers && roomMembers.length > 0) {
      const textBeforeCursor = nextVal.slice(0, cursorPos);
      const lastAtIndex = textBeforeCursor.lastIndexOf("@");
      if (lastAtIndex >= 0) {
        const query = textBeforeCursor.slice(lastAtIndex + 1);
        if (!/\s/.test(query)) {
          setMentionOpen(true);
          setMentionQuery(query);
          setMentionTriggerPos(lastAtIndex);
          setMentionIndex(0);
          return;
        }
      }
      setMentionOpen(false);
    }
  };

  const uploadFiles = useCallback(
    async (files: File[]) => {
      const targetKey = draftKey;
      // Busy from the start: converting a phone photo takes a moment, and Enter must not send without it.
      setPendingUploads((count) => count + 1);
      try {
        const accepted: File[] = [];
        let rejectedType = false;
        let tooLarge: string | null = null;
        for (const picked of files) {
          // One at a time: decoding several full-size phone photos at once can run a phone out of memory.
          const file = isImageFile(picked) ? await normalizeImageForUpload(picked) : picked;
          // The same check the server makes: the name's extension and its size cap.
          const fileType = uploadFileType(file.name);
          if (fileType === undefined) {
            rejectedType = true;
            continue;
          }
          if (file.size > fileType.maxBytes) {
            tooLarge = uploadTooLargeText(fileType);
            continue;
          }
          if (isImageFile(file) && modelSupportsImages === false) {
            toast.info("当前模型不支持图片");
            continue;
          }
          accepted.push(file);
        }
        if (rejectedType) toast.info("不支持这种文件");
        if (tooLarge !== null) toast.info(tooLarge);
        if (accepted.length === 0) return;

        setUploadError(null);
        const uploadPromises = accepted.map((file) => api.uploadMedia(file));
        const settled = await Promise.allSettled(uploadPromises);
        const results = settled.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
        // Read the saved list: the reader may have switched chats and back while uploading.
        const waiting = targetKey === null ? [] : loadDraftAttachments(targetKey);
        keepAttachments(targetKey, [...waiting, ...results]);
        const failed = settled.find((result) => result.status === "rejected");
        if (failed?.status === "rejected") {
          const error: unknown = failed.reason;
          setUploadError(error instanceof Error ? error.message : "文件上传失败");
        }
      } catch (err: unknown) {
        setUploadError(err instanceof Error ? err.message : "文件上传失败");
      } finally {
        setPendingUploads((count) => count - 1);
      }
    },
    [draftKey, keepAttachments, modelSupportsImages, toast]
  );

  const {
    isDraggingOver,
    handleOverlayDragOver,
    handleOverlayDragLeave,
    handleOverlayDrop,
  } = useWindowFileDrop({
    onDropFiles: uploadFiles,
  });

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (e.clipboardData?.files && e.clipboardData.files.length > 0) {
      const files = Array.from(e.clipboardData.files);
      if (files.length > 0) {
        e.preventDefault();
        uploadFiles(files);
      }
    }
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      uploadFiles(Array.from(e.target.files));
      e.target.value = "";
    }
  };

  const handleRemoveAttachment = (idx: number) => {
    keepAttachments(draftKey, attachmentsRef.current.filter((_, i) => i !== idx));
  };

  const handleSend = () => {
    if (isUploading || pendingSends.current.has(draftKey)) return;
    const trimmed = text.trim();
    if (!trimmed && attachments.length === 0) return;

    // The text flies from where it was typed into its bubble (utils/sendFlight.ts); its copy stands
    // over the field from here, so the field emptying does not blink.
    if (textareaRef.current) liftFromComposer(textareaRef.current, trimmed);
    const finish = (accepted: boolean) => {
      if (!accepted) {
        dropLift();
        return;
      }
      // An old acknowledgement must not erase a new draft or the conversation now on screen.
      if (draftKey !== null && (
        loadDraft(draftKey) !== text ||
        JSON.stringify(loadDraftAttachments(draftKey)) !== JSON.stringify(attachments)
      )) return;
      if (draftKeyRef.current !== draftKey) {
        if (draftKey !== null) {
          saveDraft(draftKey, "");
          saveDraftAttachments(draftKey, []);
          onDraftChange(draftKey, "");
        }
        return;
      }
      setText("");
      keepAttachments(draftKey, []);
      setMentionOpen(false);
      commitDraft("");
      textareaRef.current?.focus();
    };
    const failed = () => {
      dropLift();
      toast.error("发送失败，请重试");
    };
    try {
      const result = onSend(trimmed, attachments.length > 0 ? attachments : undefined);
      if (typeof result === "boolean") {
        finish(result);
        return;
      }
      pendingSends.current.add(draftKey);
      setSendingKeys(new Set(pendingSends.current));
      void result.then(finish).catch(failed).finally(() => {
        pendingSends.current.delete(draftKey);
        setSendingKeys(new Set(pendingSends.current));
      });
    } catch {
      failed();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      e.nativeEvent.isComposing ||
      isComposingRef.current ||
      e.keyCode === 229 ||
      e.which === 229
    ) {
      return;
    }

    if (e.key === "Escape" && text === "" && !emojiOpen) {
      e.preventDefault();
      e.stopPropagation();
      textareaRef.current?.blur();
      return;
    }

    if (skillOpen) {
      const action = skillMenuAction(e.key, skillIndex, filteredSkills.length);
      if (action.type !== "none") {
        e.preventDefault();
        if (action.type === "move") {
          setSkillIndex(action.index);
        } else if (action.type === "pick") {
          const skill = filteredSkills[skillIndex];
          if (skill) selectSkill(skill);
        } else {
          e.stopPropagation();
          setSkillDismissed(true);
        }
        return;
      }
    }

    // Mention popover keyboard navigation
    if (mentionOpen && filteredMembers.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIndex((prev) => (prev + 1) % filteredMembers.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIndex((prev) => (prev - 1 + filteredMembers.length) % filteredMembers.length);
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        const targetMember = filteredMembers[mentionIndex];
        if (targetMember) {
          selectMention(targetMember);
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMentionOpen(false);
        return;
      }
    }

    if (enterToSend) {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        handleSend();
      }
    } else {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        handleSend();
      }
    }
  };

  const isBusy = botState === "running" || botState === "waiting_approval";
  const canSend = (text.trim().length > 0 || attachments.length > 0) && !isUploading && !isSending;

  // One button, two jobs: the mic starts a recording, the same disc stops it. A recording outranks the
  // text in the box, so typing never takes away the only way to end it.
  const dictationButton = (
    <button
      type="button"
      className={cx("composer-action-btn is-mic is-circle", recorder.isRecording && "is-listening")}
      onClick={recorder.isRecording ? recorder.stop : recorder.start}
      disabled={!recorder.isRecording && ((!isRoom && !botId) || recorder.isUploading)}
      aria-label={recorder.isRecording ? "停止语音输入" : "语音输入"}
      title={recorder.isRecording ? `停止语音输入（${String(recorder.elapsedSeconds)} 秒）` : "语音输入"}
    >
      {recorder.isRecording ? (
        <span className="composer-recording-time">{recorder.elapsedSeconds} 秒</span>
      ) : (
        <Mic size={20} aria-hidden="true" />
      )}
    </button>
  );

  // Clicking the composer's padding or empty toolbar space focuses the textarea, like a single field.
  const handleContainerMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest("button, a, input, textarea, [role='menu'], [role='listbox']")) return;
    e.preventDefault();
    textareaRef.current?.focus();
  };

  const resolvedPlaceholder =
    placeholder ??
    (isRoom ? "给群里发消息" : `给 ${botName || "助手"} 发消息`);

  return (
    <>
      {isDraggingOver &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="chat-drop-overlay"
            role="dialog"
            aria-modal="true"
            aria-label="拖放上传文件"
            onDragOver={handleOverlayDragOver}
            onDragLeave={handleOverlayDragLeave}
            onDrop={handleOverlayDrop}
          >
            <div className="chat-drop-overlay-box">
              <ImagePlus size={36} className="chat-drop-overlay-icon" aria-hidden="true" />
              <span className="chat-drop-overlay-text">松开即可添加文件</span>
            </div>
          </div>,
          document.body
        )}

      <div className="composer-shell">
        <div
          className={cx("composer-container", isDraggingOver && "is-drag-over", multiline && "is-multiline", keyboardFocus && "is-keyboard-focus")}
          onMouseDown={handleContainerMouseDown}
          onFocus={() => setKeyboardFocus(keyboardIntentRef.current)}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setKeyboardFocus(false);
          }}
        >

      {skillOpen && (
        <div className="composer-skill-menu" ref={skillMenuRef} role="listbox" aria-label="选择技能">
          <div className="composer-skill-list">
            {filteredSkills.map((skill, idx) => {
              const isSelected = idx === skillIndex;
              return (
                <button
                  key={skill.name}
                  type="button"
                  className={cx("composer-skill-item", isSelected && "is-selected")}
                  role="option"
                  aria-selected={isSelected}
                  onClick={() => selectSkill(skill)}
                >
                  <span className="composer-skill-name">{skill.name}</span>
                  <span className="composer-skill-description">{skill.description}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* @ Mention Popover */}
      {mentionOpen && filteredMembers.length > 0 && (
        <div className="composer-mention-menu" ref={mentionMenuRef} role="listbox" aria-label="选择提及成员">
          <div className="composer-mention-header">选择要 @ 的成员（↑↓ 导航，回车选择）</div>
          <div className="composer-mention-list">
            {filteredMembers.map((member, idx) => {
              const isSelected = idx === mentionIndex;
              return (
                <button
                  key={member.id}
                  type="button"
                  className={cx("composer-mention-item", isSelected && "is-selected")}
                  role="option"
                  aria-selected={isSelected}
                  onClick={() => selectMention(member)}
                >
                  <span className="composer-mention-avatar"><BotAvatar avatar={member.avatar} /></span>
                  <div className="composer-mention-info">
                    <span className="composer-mention-name">{member.name}</span>
                    <span className="composer-mention-id">@{member.id}</span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {uploadError && (
        <div className="composer-alert is-error" role="alert">
          <span>{uploadError}</span>
          <button
            type="button"
            className="composer-alert-close"
            onClick={() => setUploadError(null)}
            aria-label="关闭提示"
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      )}

      {!modelSupportsImages && attachments.length > 0 && (
        <div className="composer-alert is-warning" role="alert">
          <span>当前模型不支持视觉理解，图片将作为附加媒体记录保存</span>
        </div>
      )}

      {(attachments.length > 0 || isUploading) && (
        <div className="composer-attachments-row" role="region" aria-label="待发送附件">
          {attachments.map((att, idx) => (
            <div key={idx} className={cx("composer-attachment-chip", att.kind === "file" && "is-file")}>
              {att.kind === "image" ? (
                <img
                  src={thumbnailUrl(att.url)}
                  alt={att.name || "图片"}
                  className="attachment-thumb"
                  decoding="async"
                />
              ) : (
                <div className="attachment-icon-placeholder" aria-hidden="true">
                  <FileText size={16} />
                </div>
              )}
              <div className="attachment-chip-info">
                <span className="attachment-chip-name" title={att.name || (att.kind === "image" ? "图片" : "文件")}>
                  {att.name || (att.kind === "image" ? "图片" : "文件")}
                </span>
                {/* A ready attachment needs no status word: only a file's size adds anything. */}
                {att.kind === "file" && att.size !== undefined && (
                  <span className="attachment-chip-status">{formatFileSize(att.size)}</span>
                )}
              </div>
              <button
                type="button"
                className="btn-remove-attachment"
                onClick={() => handleRemoveAttachment(idx)}
                aria-label={`移除 ${att.name || (att.kind === "image" ? "图片" : "文件")}`}
                title="移除"
              >
                <X size={12} aria-hidden="true" />
              </button>
            </div>
          ))}
          {isUploading && (
            <div className="composer-attachment-chip is-uploading" role="status" aria-label="文件上传中">
              <Spinner size={14} />
              <div className="attachment-chip-info">
                <span className="attachment-chip-name">正在上传…</span>
                <span className="attachment-chip-status">请稍候</span>
              </div>
            </div>
          )}
        </div>
      )}


      <div className="composer-row">
        <div className="composer-bottom-left">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            style={{ display: "none" }}
            onChange={handleFileSelect}
          />
          <IconButton
            icon={Paperclip}
            label="上传文件"
            className="composer-plus-btn"
            onClick={() => fileInputRef.current?.click()}
            disabled={(!isRoom && !botId) || isUploading || isSending}
          />
        </div>

        <textarea
          ref={textareaRef}
          className="composer-textarea"
          data-chat-composer="true"
          value={text}
          readOnly={isSending}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            setTimeout(() => {
              isComposingRef.current = false;
            }, 20);
          }}
          placeholder={resolvedPlaceholder}
          aria-label="消息输入框"
          rows={1}
        />

        <div className="composer-inside-right">
          <div className="composer-emoji-anchor">
            <IconButton
              icon={Smile}
              label="表情"
              variant="ghost"
              size="sm"
              className="composer-smile-btn"
              // Same as the emoji themselves: pressing the smile must not pull the caret out of the box.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => (emojiOpen ? closeEmoji() : setEmojiOpen(true))}
              disabled={(!isRoom && !botId) || isSending}
            />
            {emojiOpen && <EmojiPicker onPick={insertEmoji} onClose={closeEmoji} />}
          </div>
          {isSending ? (
            <button type="button" className="composer-action-btn is-send is-circle" disabled aria-busy="true" aria-label="正在发送" title="正在发送">
              <Spinner size={16} />
            </button>
          ) : recorder.isRecording ? (
            dictationButton
          ) : isBusy && !canSend ? (
            <button
              type="button"
              className="composer-action-btn is-stop is-circle"
              onClick={onAbort}
              aria-label="停止回复"
              title="停止回复"
            >
              <Square size={13} fill="currentColor" strokeWidth={0} aria-hidden="true" />
            </button>
          ) : isUploading ? (
            // Uploading keeps the send slot: swapping in the mic mid-upload made the button jump
            // back and forth, and offered a recording while the attachment was still in flight.
            <button
              type="button"
              className="composer-action-btn is-send is-circle"
              disabled
              aria-label="文件上传中"
              title="文件上传中"
            >
              <Spinner size={16} />
            </button>
          ) : !canSend && dictationEnabled ? (
            // Empty box: the round button is the mic, as in Telegram; typing turns it into send.
            dictationButton
          ) : (
            <button
              type="button"
              className={cx("composer-action-btn is-send is-circle", canSend && "is-active")}
              onPointerDown={(e) => e.preventDefault()}
              onClick={handleSend}
              disabled={!canSend}
              aria-label="发送消息"
              title={isBusy ? "插话发送" : "发送消息"}
            >
              <SendHorizonal size={18} className="composer-send-arrow" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </div>
  </div>
  </>
  );
};
