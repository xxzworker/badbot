import React, { useEffect, useRef, useState } from "react";
import { Pencil, Trash2 } from "lucide-react";
import {
  MEMORY_TAGS,
  groupMemoriesByTag,
  splitMemoryTag,
  type BotConfigView,
  type BotId,
  type BotView,
  type MemoryListResult,
  type MemoryScope,
  type MemoryView,
} from "@pibot/protocol";
import { api } from "../api/index.js";
import { Button, IconButton, SettingsGroup, TextArea, cx, useConfirm, useToast } from "../ui/index.js";
import { notebookText, planNotebook } from "../utils/memoryNotebook.js";

interface MemorySectionProps {
  botId?: BotId | undefined;
  bots?: Array<BotView | BotConfigView> | undefined;
  /** Seeds the first render for tests; the effect still refreshes from the API. */
  initialData?: MemoryListResult | undefined;
  initialLoading?: boolean | undefined;
}

/** 关于你, or one bot's own notes: read as one document, edited as one. */
interface Notebook {
  key: string;
  scope: MemoryScope;
  botId: BotId | null;
  title: string;
  description?: string;
  empty: string;
  notes: MemoryView[];
  /** newest first */
  journals: MemoryView[];
  chars: number;
  max: number;
}

function formatJournalDate(epochMs: number): string {
  const date = new Date(epochMs);
  return `${String(date.getFullYear())}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function journalDays(journals: readonly MemoryView[]): Array<[string, MemoryView[]]> {
  const days = new Map<string, MemoryView[]>();
  for (const row of journals) {
    const day = formatJournalDate(row.createdAt);
    days.set(day, [...(days.get(day) ?? []), row]);
  }
  return [...days.entries()];
}

/** A bot note's body, folded under its line and fetched when first opened. Saving it blank removes it. */
const NoteBodyView: React.FC<{ note: MemoryView; chars: number; onSaved: () => Promise<void> }> = ({ note, chars, onSaved }) => {
  const toast = useToast();
  const [body, setBody] = useState<string | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try {
      setBody((await api.getNoteBody(note.id)).body);
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法加载正文");
    }
  };

  const save = async () => {
    if (draft === null) return;
    setSaving(true);
    setError(null);
    try {
      await api.saveNoteBody(note.id, draft);
      setBody(draft);
      setDraft(null);
      await onSaved();
      toast.success(draft.trim() === "" ? "正文已删除" : "正文已保存");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "保存正文失败");
    } finally {
      setSaving(false);
    }
  };

  return (
    <details
      className="memory-note-body"
      onToggle={(event) => {
        if (event.currentTarget.open && body === null) void load();
      }}
    >
      <summary>正文 · {chars.toLocaleString()} 字</summary>
      {error !== null && (
        <p className="settings-inline-error" role="alert">
          {error}
        </p>
      )}
      {draft !== null ? (
        <div className="memory-doc__editor">
          <TextArea
            value={draft}
            rows={Math.min(24, Math.max(6, draft.split("\n").length + 1))}
            aria-label="编辑正文"
            onChange={(event) => setDraft(event.target.value)}
          />
          <p className="memory-doc__hint">清空后保存会删掉正文。</p>
          <div className="memory-doc__actions">
            <Button size="sm" variant="primary" loading={saving} onClick={() => void save()}>
              保存
            </Button>
            <Button size="sm" onClick={() => setDraft(null)}>
              取消
            </Button>
          </div>
        </div>
      ) : body !== null ? (
        <>
          <div className="memory-note-body__text">{body}</div>
          <Button size="sm" variant="ghost" icon={Pencil} onClick={() => setDraft(body)}>
            编辑正文
          </Button>
        </>
      ) : (
        error === null && <div className="settings-loading">正在加载正文…</div>
      )}
    </details>
  );
};

const NotebookGroup: React.FC<{
  notebook: Notebook;
  botName: (id: BotId) => string;
  onSaved: () => Promise<void>;
  onRemoveJournal: (row: MemoryView) => void;
}> = ({ notebook, botName, onSaved, onRemoveJournal }) => {
  const toast = useToast();
  const confirm = useConfirm();
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const plan = draft === null ? null : planNotebook(notebook.notes, draft);
  const chars = plan === null || plan.error !== null ? notebook.chars : plan.chars;
  const over = chars > notebook.max;
  const problem =
    plan?.error ?? error ?? (plan !== null && over ? `超出 ${String(chars - notebook.max)} 字，删掉或缩短几条再保存。` : null);

  const save = async () => {
    if (plan === null || plan.error !== null || over) return;
    if (plan.remove.length === 0 && plan.add.length === 0) {
      setDraft(null);
      return;
    }
    // An edited line is a new note to the store, so its body would go with the old one.
    const withBody = notebook.notes.filter((note) => note.bodyChars !== undefined && plan.remove.includes(note.id));
    if (
      withBody.length > 0 &&
      !(await confirm({
        title: "连同正文一起删除？",
        description: `${withBody.map((note) => `「${splitMemoryTag(note.text).text}」`).join("、")}有正文，保存后正文会一起删除（改过字的行也算删除）。`,
        confirmLabel: "删除并保存",
        danger: true,
      }))
    ) {
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api.saveMemoryNotes({
        scope: notebook.scope,
        ...(notebook.botId !== null ? { botId: notebook.botId } : {}),
        remove: plan.remove,
        add: plan.add,
      });
      setDraft(null);
      await onSaved();
      toast.success("记忆已保存");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "保存记忆失败");
    } finally {
      setSaving(false);
    }
  };

  const groups = groupMemoriesByTag(notebook.notes);
  return (
    <SettingsGroup
      title={notebook.title}
      {...(notebook.description !== undefined ? { description: notebook.description } : {})}
      actions={
        <>
          <span className={cx("memory-doc__count", over && "is-over")}>
            {chars.toLocaleString()} / {notebook.max.toLocaleString()} 字
          </span>
          {draft === null && (
            <Button
              size="sm"
              variant="ghost"
              icon={Pencil}
              onClick={() => {
                setError(null);
                setDraft(notebookText(notebook.notes));
              }}
            >
              编辑
            </Button>
          )}
        </>
      }
    >
      {draft !== null ? (
        <div className="memory-doc__editor">
          <TextArea
            value={draft}
            rows={Math.min(24, Math.max(6, draft.split("\n").length + 1))}
            aria-label={`编辑「${notebook.title}」`}
            placeholder={"## 偏好\n- 回答简短，先给结论"}
            onChange={(event) => setDraft(event.target.value)}
          />
          <p className="memory-doc__hint">每行一条，按小标题分组：{MEMORY_TAGS.map((tag) => `## ${tag}`).join("、")}。</p>
          {problem !== null && (
            <p className="settings-inline-error" role="alert">
              {problem}
            </p>
          )}
          <div className="memory-doc__actions">
            <Button
              size="sm"
              variant="primary"
              loading={saving}
              disabled={plan?.error !== null || over}
              onClick={() => void save()}
            >
              保存
            </Button>
            <Button size="sm" onClick={() => setDraft(null)}>
              取消
            </Button>
          </div>
        </div>
      ) : groups.length === 0 ? (
        <p className="memory-doc__empty">{notebook.empty}</p>
      ) : (
        <div className="memory-doc">
          {groups.map((group) => (
            <div className="memory-doc__group" key={group.tag}>
              <h3 className="memory-doc__heading">{group.tag}</h3>
              <ul>
                {group.items.map((note) => (
                  <li key={note.id}>
                    {splitMemoryTag(note.text).text}
                    {note.bodyChars !== undefined && <NoteBodyView note={note} chars={note.bodyChars} onSaved={onSaved} />}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
      {notebook.journals.length > 0 && (
        <details className="memory-journal">
          <summary>日志 · {notebook.journals.length} 条</summary>
          {journalDays(notebook.journals).map(([day, rows]) => (
            <div className="memory-journal__day" key={day}>
              <time className="memory-journal__date" dateTime={day}>
                {day}
              </time>
              <ul>
                {rows.map((row) => (
                  <li key={row.id}>
                    <span className="memory-journal__text">
                      {row.text}
                      {row.scope === "user" && row.authorBotId !== null && row.authorBotId !== undefined && (
                        <span className="memory-journal__author">（{botName(row.authorBotId)}记下）</span>
                      )}
                    </span>
                    <IconButton size="sm" icon={Trash2} label="删除这条日志" onClick={() => onRemoveJournal(row)} />
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </details>
      )}
    </SettingsGroup>
  );
};

export const MemorySection: React.FC<MemorySectionProps> = ({
  botId,
  bots = [],
  initialData,
  initialLoading,
}) => {
  const toast = useToast();
  const confirm = useConfirm();
  const [data, setData] = useState<MemoryListResult | null>(initialData ?? null);
  const [loading, setLoading] = useState(initialLoading ?? true);
  const [error, setError] = useState<string | null>(null);
  const loadVersion = useRef(0);
  const currentBotId = useRef(botId);
  currentBotId.current = botId;
  // A bot's own page passes no list, but its title and shared journals name bots.
  const [fetchedBots, setFetchedBots] = useState<BotConfigView[]>([]);
  const namedBots = bots.length > 0 ? bots : fetchedBots;

  const load = async () => {
    if (currentBotId.current !== botId) return;
    const version = ++loadVersion.current;
    const isCurrent = () => currentBotId.current === botId && loadVersion.current === version;
    setLoading(true);
    try {
      const result = await api.getMemories(botId);
      if (!isCurrent()) return;
      setData(result);
      setError(null);
    } catch (reason) {
      if (!isCurrent()) return;
      setError(reason instanceof Error ? reason.message : "无法加载记忆列表");
    } finally {
      if (isCurrent()) setLoading(false);
    }
  };
  useEffect(() => {
    void load();
    return () => { loadVersion.current += 1; };
  }, [botId]);
  useEffect(() => {
    if (bots.length > 0) return;
    let cancelled = false;
    void api
      .getBots()
      .then((res) => {
        if (!cancelled) setFetchedBots(res.bots);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [bots.length]);

  const botName = (id: BotId) => namedBots.find((bot) => bot.id === id)?.name ?? id;

  const removeJournal = async (row: MemoryView) => {
    const ok = await confirm({
      title: "删除这条日志？",
      description: "删除后助手不会再看到它。",
      confirmLabel: "删除日志",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteMemory(row.id);
      await load();
      toast.success("日志已删除");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "删除日志失败");
    }
  };

  if (data === null) {
    return (
      <section className="memory-section" id="memory">
        {loading || error === null ? (
          <div className="settings-loading">正在加载记忆…</div>
        ) : (
          <p className="settings-inline-error" role="alert">
            {error}
          </p>
        )}
      </section>
    );
  }

  const rowsOf = (kind: MemoryView["kind"], scope: MemoryScope, id: BotId | null) =>
    data.memories.filter((row) => row.kind === kind && row.scope === scope && (scope === "user" || row.botId === id));
  const newestFirst = (rows: MemoryView[]) => [...rows].sort((a, b) => b.createdAt - a.createdAt);
  // Own keys only: a bot named "constructor" must not read Object.prototype.
  const botChars = (id: BotId): number => {
    const chars = Object.hasOwn(data.usage.botChars, id) ? data.usage.botChars[id] : undefined;
    return typeof chars === "number" ? chars : 0;
  };
  const notebooks: Notebook[] = [
    {
      key: "user",
      scope: "user",
      botId: null,
      title: "关于你",
      description: "所有助手共享。",
      empty: "助手了解到你的偏好和背景后会记在这里。",
      notes: rowsOf("note", "user", null),
      journals: newestFirst(rowsOf("journal", "user", null)),
      chars: data.usage.userChars,
      max: data.usage.userMax,
    },
    ...(botId !== undefined ? [botId] : namedBots.map((bot) => bot.id)).map((id): Notebook => ({
      key: id,
      scope: "bot",
      botId: id,
      title: botName(id),
      empty: "还没有记下什么。",
      notes: rowsOf("note", "bot", id),
      journals: newestFirst(rowsOf("journal", "bot", id)),
      chars: botChars(id),
      max: data.usage.botMax,
    })),
  ];

  return (
    <section className="memory-section" id="memory">
      {error !== null && (
        <p className="settings-inline-error" role="alert">
          {error}
        </p>
      )}
      {notebooks.map((notebook) => (
        <NotebookGroup
          key={notebook.key}
          notebook={notebook}
          botName={botName}
          onSaved={load}
          onRemoveJournal={(row) => void removeJournal(row)}
        />
      ))}
    </section>
  );
};
