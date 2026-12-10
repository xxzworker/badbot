import React, { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, RefreshCw, Trash2 } from "lucide-react";
import type { SkillView } from "@pibot/protocol";
import { api } from "../api/index.js";
import { useHash } from "../router/index.js";
import { renderMarkdown, subscribeMarkdownFeatures } from "../utils/markdown.js";
import { Button, cx, IconButton, SettingsGroup, SettingsRow, useConfirm, useToast } from "../ui/index.js";

function updatedLabel(ms: number): string {
  const date = new Date(ms);
  return `${String(date.getMonth() + 1)}月${String(date.getDate())}日更新`;
}

/** The skill a `#skill-<name>` hash points at (chat skill pills link here); null for any other hash. */
export function skillFromHash(hash: string): string | null {
  if (!hash.startsWith("#skill-")) return null;
  try {
    return decodeURIComponent(hash.slice("#skill-".length)) || null;
  } catch {
    return null;
  }
}

/** The body as a reader wants it: frontmatter is metadata for the loader, not for the screen. */
export function stripFrontmatter(body: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(body);
  return match === null ? body : body.slice(match[0].length);
}

/** Global workspace and builtin skill catalog. Rows stay cheap; opening one reads its SKILL.md. */
export const SkillsSection: React.FC = () => {
  const toast = useToast();
  const confirm = useConfirm();
  const [skills, setSkills] = useState<SkillView[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const [bodies, setBodies] = useState<Record<string, string>>({});
  const [bodyError, setBodyError] = useState<string | null>(null);
  const bodyRequest = useRef(0);
  const hash = useHash();
  const [, refreshMarkdown] = useState(0);
  useEffect(() => subscribeMarkdownFeatures(() => refreshMarkdown((version) => version + 1)), []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setSkills((await api.getSkills()).skills);
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法加载技能");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // A chat skill pill lands here with #skill-<name>: bring the row into view and flash it.
  useEffect(() => {
    const name = skillFromHash(hash);
    if (name === null || skills === null || !skills.some((skill) => skill.name === name)) return;
    const frame = requestAnimationFrame(() => {
      document.getElementById(`skill-${name}`)?.scrollIntoView({ block: "center" });
      setHighlighted(name);
    });
    const timer = setTimeout(() => setHighlighted(null), 1600);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [hash, skills]);

  const toggleSkill = async (skill: SkillView) => {
    const request = ++bodyRequest.current;
    if (opened === skill.name) {
      setOpened(null);
      return;
    }
    setOpened(skill.name);
    setBodyError(null);
    if (bodies[skill.name] !== undefined) return;
    try {
      const detail = await api.getSkill(skill.name);
      setBodies((prev) => ({ ...prev, [skill.name]: detail.body }));
    } catch (reason) {
      if (request !== bodyRequest.current) return;
      setBodyError(reason instanceof Error ? reason.message : "无法读取技能内容");
    }
  };

  const remove = async (skill: SkillView) => {
    const ok = await confirm({
      title: `删除技能「${skill.name}」？`,
      description: "助手下一轮对话起就不再看到它。",
      confirmLabel: "删除技能",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteSkill(skill.name);
      await load();
      toast.success("技能已删除");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "删除技能失败");
    }
  };

  return (
    <SettingsGroup
      title="技能"
      actions={
        <Button size="sm" icon={RefreshCw} loading={loading} onClick={() => void load()}>
          刷新
        </Button>
      }
    >
      {error !== null && (
        <p className="settings-inline-error" role="alert">
          {error}
        </p>
      )}
      {loading && skills === null && <SettingsRow label="正在加载技能" description="正在扫描工作区和内置技能。" />}
      {skills !== null && skills.length === 0 && (
        <SettingsRow label="还没有技能" description="助手做完一件以后还会用到的事，会自己记下来。" />
      )}
      {(skills ?? []).map((skill) => {
        const isOpen = opened === skill.name;
        const body = bodies[skill.name];
        return (
          <React.Fragment key={skill.name}>
            <SettingsRow
              id={`skill-${skill.name}`}
              className={cx("settings-skill-row", "settings-row--inline", highlighted === skill.name && "is-highlighted")}
              label={
                <span className="settings-skill-label">
                  <span>{skill.name}</span>
                  {skill.builtin === true && <span className="settings-muted-tag">内置</span>}
                </span>
              }
              description={`${skill.description} · ${updatedLabel(skill.updatedAt)}`}
            >
              <IconButton
                size="sm"
                icon={isOpen ? ChevronUp : ChevronDown}
                label={`${isOpen ? "收起" : "查看"}技能 ${skill.name}`}
                onClick={() => void toggleSkill(skill)}
              />
              {skill.builtin !== true && (
                <IconButton size="sm" icon={Trash2} label={`删除技能 ${skill.name}`} onClick={() => void remove(skill)} />
              )}
            </SettingsRow>
            {isOpen && (
              <div className="settings-skill-body">
                {bodyError !== null ? (
                  <p className="settings-inline-error" role="alert">
                    {bodyError}
                  </p>
                ) : body === undefined ? (
                  <p className="settings-skill-loading">正在读取 SKILL.md…</p>
                ) : (
                  <div
                    className="markdown-body"
                    // eslint-disable-next-line react/no-danger -- renderMarkdown sanitises its own output
                    dangerouslySetInnerHTML={{ __html: renderMarkdown(stripFrontmatter(body)) }}
                  />
                )}
              </div>
            )}
          </React.Fragment>
        );
      })}
    </SettingsGroup>
  );
};
