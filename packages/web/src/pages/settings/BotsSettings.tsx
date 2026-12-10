import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Bot, ChevronRight, Download, Eraser, Plus, Trash2 } from "lucide-react";
import {
  DEFAULT_CAPABILITIES,
  THINKING_LEVELS,
  isThinkingLevel,
  type BotCapabilities,
  type BotConfigView,
  type BusyInputMode,
  type HostView,
  type ModelOption,
  type ThinkingLevelSetting,
} from "@pibot/protocol";
import { api, ApiRequestError } from "../../api/index.js";
import { useAuth } from "../../auth/AuthContext.js";
import { mutedBotsForNotification } from "../../utils/mutedBots.js";
import { Link, useNavigate, usePathname } from "../../router/index.js";
import { ROUTES, decodeRouteId } from "../../router/routes.js";
import { WakeupsSection } from "./WakeupsSection.js";
import { WebhookSection } from "./WebhookSection.js";
import {
  Button,
  EmptyState,
  Field,
  Select,
  SettingsGroup,
  SettingsHeader,
  SettingsRow,
  Spinner,
  Switch,
  TextArea,
  TextInput,
  useConfirm,
  useToast,
} from "../../ui/index.js";
import { AvatarPicker } from "../../components/AvatarPicker.js";
import { botAvatarOf } from "../../components/BotAvatar.js";
import { AvatarRing } from "../../components/AvatarRing.js";
import { CreateBotDialog } from "../../components/CreateBotDialog.js";
import { CONTEXT_BUDGET_PRESETS, SettingsLoadError, THINKING_LABELS, formatTokens } from "./SettingsShared.js";

interface BotFormState {
  id: string;
  name: string;
  avatar: string | null;
  persona: string;
  model: string;
  contextBudget: number | null;
  thinkingLevel: ThinkingLevelSetting | null;
  machine: string | null;
  busyMode: BusyInputMode;
  quietEnabled: boolean;
  quietStart: string;
  quietEnd: string;
  capabilities: BotCapabilities;
}

function formFromBot(bot: BotConfigView): BotFormState {
  return {
    id: bot.id,
    name: bot.name,
    avatar: bot.avatar,
    persona: bot.persona,
    model: bot.model,
    contextBudget: bot.contextBudgetTokens ?? null,
    thinkingLevel: bot.thinkingLevel ?? null,
    machine: bot.machine ?? null,
    busyMode: bot.busyMode,
    quietEnabled: bot.quietHours !== null,
    quietStart: bot.quietHours?.start ?? "23:00",
    quietEnd: bot.quietHours?.end ?? "08:00",
    capabilities: { ...DEFAULT_CAPABILITIES, ...bot.capabilities },
  };
}

/** The offline models are named 离线演示模型 / 离线备用模型 in core; show each as named. */
function modelLabel(model: ModelOption | undefined, fallback: string): string {
  return model?.name || fallback;
}

const BUSY_MODES: Record<BusyInputMode, [string, string]> = {
  steer: ["插话", "在当前步骤完成后读到新消息"],
  queue: ["排队", "等当前回答结束后再处理"],
  interrupt: ["打断", "立即停止当前回答，处理新消息"],
};

export interface BotsSettingsProps {
  onResetConversation?: ((botId: string) => Promise<void>) | undefined;
  onBotCreated?: ((bot: BotConfigView) => void) | undefined;
}

export const BotsSettings: React.FC<BotsSettingsProps> = ({ onResetConversation, onBotCreated }) => {
  const pathname = usePathname();
  const navigate = useNavigate();
  const toast = useToast();
  const confirm = useConfirm();
  const { profile, updateProfile } = useAuth();
  // /settings/bots/:id, or /settings/bots/:id/library for the bot's 资料库
  const [detailSegment] = pathname.startsWith(`${ROUTES.settings.bots}/`)
    ? pathname.slice(`${ROUTES.settings.bots}/`.length).split("/")
    : [];
  const detailId = detailSegment ? decodeRouteId(detailSegment) ?? detailSegment : null;
  const [bots, setBots] = useState<BotConfigView[]>([]);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [hosts, setHosts] = useState<HostView[]>([]);
  const [updatingMachine, setUpdatingMachine] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // A failed first load is not an empty list: it gets its own state so the page can offer a retry.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [form, setForm] = useState<BotFormState | null>(null);
  const [saved, setSaved] = useState<BotFormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  // Rarely changed settings stay folded; a #webhook link opens them.
  const [moreOpen, setMoreOpen] = useState(() => typeof window !== "undefined" && window.location.hash === "#webhook");

  // The chat header's 定时任务 entry lands here with #wakeups; jump to the section once loaded.
  const scrolledHashFor = useRef<string | null>(null);
  useEffect(() => {
    if (!detailId || form === null || scrolledHashFor.current === detailId) return;
    const hash = window.location.hash;
    if (hash !== "#wakeups" && hash !== "#webhook") return;
    scrolledHashFor.current = detailId;
    const frame = requestAnimationFrame(() => {
      document.getElementById(hash.slice(1))?.scrollIntoView({ block: "start" });
    });
    return () => cancelAnimationFrame(frame);
  }, [detailId, form]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [botResult, modelResult, hostsResult] = await Promise.all([
        api.getBots(),
        api.getModels(),
        api.getHosts().catch((err: unknown) => {
          if (err instanceof ApiRequestError && err.status === 404) {
            return { hosts: [], publicKey: "" };
          }
          return { hosts: [], publicKey: "" };
        }),
      ]);
      setBots(botResult.bots);
      setModels(modelResult.models);
      setHosts(hostsResult.hosts || []);
      setLoadError(null);
    } catch (reason: unknown) {
      setLoadError(reason instanceof Error ? reason.message : "无法加载助手列表");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    const target = detailId
      ? bots.find((bot) => bot.id === detailId)
      : undefined;
    if (target) {
      const next = formFromBot(target);
      // An immediate machine save updates bots too; keep the rest of this bot's draft.
      setForm((current) => current?.id === target.id ? current : next);
      setSaved((current) => current?.id === target.id ? current : next);
    } else if (!detailId) {
      setForm(null);
      setSaved(null);
    }
  }, [detailId, bots]);

  const dirty = useMemo(
    () =>
      form !== null &&
      saved !== null &&
      JSON.stringify(form) !== JSON.stringify(saved),
    [form, saved],
  );
  const modelNames = useMemo(
    () => new Map(models.map((model) => [model.id, model])),
    [models],
  );
  const groupedModels = useMemo(() => {
    const grouped = new Map<string, ModelOption[]>();
    for (const model of models)
      grouped.set(model.provider, [
        ...(grouped.get(model.provider) ?? []),
        model,
      ]);
    return [...grouped.entries()];
  }, [models]);
  const displayModel = (id: string) => modelLabel(modelNames.get(id), id);
  const update = <K extends keyof BotFormState>(
    key: K,
    value: BotFormState[K],
  ) => setForm((current) => (current ? { ...current, [key]: value } : current));

  const handleMachineChange = async (machineId: string | null) => {
    if (!form || !detailId || updatingMachine) return;
    const previous = form.machine;
    update("machine", machineId);
    setUpdatingMachine(true);
    try {
      const updated = await api.updateBot(detailId, { machine: machineId });
      setBots((current) => current.map((bot) => (bot.id === updated.id ? updated : bot)));
      setSaved((prev) => (prev?.id === detailId ? { ...prev, machine: machineId } : prev));
      const targetName = machineId
        ? hosts.find((h) => h.id === machineId)?.name || machineId
        : "本机工作区";
      toast.success(`已切换工作电脑为 ${targetName}`);
    } catch (err: unknown) {
      setForm((current) => current?.id === detailId ? { ...current, machine: previous } : current);
      toast.error(err instanceof Error ? err.message : "切换电脑失败");
    } finally {
      setUpdatingMachine(false);
    }
  };

  /** Muting is an owner preference, so it saves on its own instead of waiting for 保存. */
  const setNotify = async (botId: string, on: boolean) => {
    const muted = profile?.preferences.mutedBots ?? [];
    const next = mutedBotsForNotification(muted, botId, on);
    try {
      await updateProfile({ preferences: { mutedBots: next } });
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "保存通知设置失败");
    }
  };

  const save = async () => {
    if (!form || !detailId) return;
    setSaving(true);
    try {
      const updated = await api.updateBot(detailId, {
        name: form.name.trim(),
        avatar: form.avatar,
        persona: form.persona,
        model: form.model,
        contextBudgetTokens: form.contextBudget,
        thinkingLevel: form.thinkingLevel,
        machine: form.machine,
        busyMode: form.busyMode,
        quietHours: form.quietEnabled
          ? { start: form.quietStart, end: form.quietEnd }
          : null,
        capabilities: form.capabilities,
      });
      setBots((current) =>
        current.map((bot) => (bot.id === updated.id ? updated : bot)),
      );
      const next = formFromBot(updated);
      setForm(next);
      setSaved(next);
      toast.success("助手设置已保存");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "保存助手设置失败");
    } finally {
      setSaving(false);
    }
  };

  const resetConversation = async () => {
    if (!detailId || !onResetConversation) return;
    const ok = await confirm({
      title: "清空当前对话？",
      description: "当前对话会移入归档，长期记忆保留，以后仍可搜索到。",
      confirmLabel: "清空",
      danger: true,
    });
    if (!ok) return;
    try {
      await onResetConversation(detailId);
      toast.success("已清空当前对话");
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "清空对话失败");
    }
  };

  const exportChat = async () => {
    if (!detailId || !form) return;
    try {
      const text = await api.exportBot(detailId);
      const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = `${form.name || detailId}-聊天记录.md`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "导出失败");
    }
  };

  const remove = async () => {
    if (!detailId || !form) return;
    if (bots.length <= 1) {
      setError("无法删除系统中唯一的助手");
      return;
    }
    const ok = await confirm({
      title: "删除这个助手？",
      description: "对话记录会移入归档，助手配置将被删除。",
      confirmLabel: "删除助手",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteBot(detailId);
      const remaining = bots.filter((bot) => bot.id !== detailId);
      setBots(remaining);
      navigate(ROUTES.settings.bots);
      toast.success("助手已删除");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "删除助手失败");
    }
  };

  if (loading)
    return (
      <div className="settings-content">
        <div className="list-skeleton">
          <div className="skeleton-row">
            <div className="skeleton-avatar" />
            <div className="skeleton-content">
              <div className="skeleton-line is-title" />
              <div className="skeleton-line is-sub" />
            </div>
          </div>
          <div className="skeleton-row">
            <div className="skeleton-avatar" />
            <div className="skeleton-content">
              <div className="skeleton-line is-title" />
              <div className="skeleton-line is-sub" />
            </div>
          </div>
        </div>
      </div>
    );
  if (loadError !== null)
    return (
      <div className="settings-content">
        <SettingsLoadError message={loadError} onRetry={() => void load()} />
      </div>
    );
  if (!detailId)
    return (
      <div className="settings-content">
        <SettingsHeader
          title="助手"
          actions={
            <Button
              variant="primary"
              icon={Plus}
              onClick={() => setCreateOpen(true)}
            >
              新建助手
            </Button>
          }
        />
        {error && (
          <p className="settings-inline-error" role="alert">
            {error}
          </p>
        )}

        <SettingsGroup>
          {bots.length === 0 ? (
            <EmptyState
              icon={Bot}
              title="还没有助手"
              description="创建一个助手，开始你的第一个对话。"
              action={
                <Button
                  variant="primary"
                  icon={Plus}
                  onClick={() => setCreateOpen(true)}
                >
                  新建助手
                </Button>
              }
            />
          ) : (
            <div className="bot-list">
              {bots.map((bot) => (
                <Link
                  key={bot.id}
                  to={ROUTES.settings.bot(bot.id)}
                  className="bot-list-row"
                >
                  <span className="bot-list-avatar">
                    <AvatarRing avatar={bot.avatar} size="sm" />
                  </span>
                  <div className="bot-list-row__main">
                    <strong>{bot.name}</strong>
                    <p>{displayModel(bot.model)}</p>
                  </div>
                  <ChevronRight size={16} className="settings-link-row__chevron" aria-hidden="true" />
                </Link>
              ))}
            </div>
          )}
        </SettingsGroup>

        <CreateBotDialog
          open={createOpen}
          onClose={() => setCreateOpen(false)}
          existingIds={bots.map((b) => b.id)}
          existingBots={bots}
          onCreated={(created) => { setBots((current) => [...current, created]); onBotCreated?.(created); }}
        />
      </div>
    );

  const bot = bots.find((item) => item.id === detailId);
  if (!bot || !form)
    return (
      <div className="settings-content">
        <EmptyState
          icon={Bot}
          title="助手不存在"
          description="返回助手列表后选择一个有效的助手。"
          action={
            <Button onClick={() => navigate(ROUTES.settings.bots)}>
              返回助手列表
            </Button>
          }
        />
      </div>
    );
  const modelWindow = modelNames.get(form.model)?.contextWindow;
  // A value saved through the API may not be one of the presets; keep it selectable.
  const customBudget =
    form.contextBudget !== null &&
    form.contextBudget !== 0 &&
    !CONTEXT_BUDGET_PRESETS.some((preset) => preset.tokens === form.contextBudget);
  // Budgets above the model's window mean nothing, so only offer what fits (plus the saved value).
  const budgetOptions = CONTEXT_BUDGET_PRESETS.filter(
    (preset) =>
      preset.tokens === 0 ||
      typeof modelWindow !== "number" ||
      preset.tokens <= modelWindow ||
      preset.tokens === form.contextBudget,
  );
  return (
    <div className="settings-content settings-content--bot">
      <SettingsHeader
        title={form.name || bot.name}
        actions={
          <Button
            icon={ArrowLeft}
            className="settings-bot-back"
            onClick={() => navigate(ROUTES.settings.bots)}
          >
            返回列表
          </Button>
        }
      />
      {error && (
        <p className="settings-inline-error" role="alert">
          {error}
        </p>
      )}
      <SettingsGroup>
        <Link to={ROUTES.bot(bot.id)} className="settings-link-row">
          <Bot size={18} strokeWidth={1.7} aria-hidden="true" />
          <span>助手资料</span>
          <ChevronRight size={16} className="settings-link-row__chevron" aria-hidden="true" />
        </Link>
      </SettingsGroup>
      <SettingsGroup title="基本信息">
        <SettingsRow label="名称" stacked>
          <TextInput
            aria-label="助手名称"
            value={form.name}
            onChange={(event) => update("name", event.target.value)}
          />
        </SettingsRow>
        <SettingsRow label="头像" stacked>
          <AvatarPicker avatar={botAvatarOf({ id: form.id, avatar: form.avatar })} onChange={(avatar) => update("avatar", avatar)} emojis />
        </SettingsRow>
        <div className="settings-persona">
          <Field
            label="人设"
            aside={`${form.persona.length}/2000`}
          >
            {(id, describedBy) => (
              <TextArea
                id={id}
                rows={5}
                maxLength={2000}
                value={form.persona}
                onChange={(event) => update("persona", event.target.value)}
                aria-describedby={describedBy}
                placeholder="例如：你是一位耐心的系统性能专家。"
              />
            )}
          </Field>
        </div>
      </SettingsGroup>
      <SettingsGroup title="模型">
        <SettingsRow label="模型">
          <Select
            aria-label="模型"
            value={form.model}
            onChange={(event) => update("model", event.target.value)}
          >
            {!modelNames.has(form.model) && (
              <option value={form.model}>{displayModel(form.model)}（未启用）</option>
            )}
            {groupedModels.map(([provider, providerModels]) => (
              <optgroup
                key={provider}
                label={providerModels[0]?.providerName ?? provider}
              >
                {providerModels.map((model) => (
                  <option key={model.id} value={model.id}>
                    {modelLabel(model, model.id)}
                  </option>
                ))}
              </optgroup>
            ))}
          </Select>
        </SettingsRow>
        <SettingsRow
          label="上下文长度"
          description={
            typeof modelWindow === "number"
              ? `接近这个长度时自动压缩旧对话；当前模型窗口 ${formatTokens(modelWindow)}。`
              : "接近这个长度时自动压缩旧对话。"
          }
        >
          <Select
            aria-label="上下文长度"
            value={form.contextBudget === null ? "" : String(form.contextBudget)}
            onChange={(event) =>
              update("contextBudget", event.target.value === "" ? null : Number(event.target.value))
            }
          >
            <option value="">默认（跟随全局设置）</option>
            {customBudget && form.contextBudget !== null && (
              <option value={String(form.contextBudget)}>{formatTokens(form.contextBudget)}</option>
            )}
            {budgetOptions.map((preset) => (
              <option key={preset.tokens} value={String(preset.tokens)}>
                {preset.label}
              </option>
            ))}
          </Select>
        </SettingsRow>
        <SettingsRow label="思考程度">
          <Select
            aria-label="助手思考程度"
            value={form.thinkingLevel ?? ""}
            onChange={(event) => {
              const value = event.target.value;
              update("thinkingLevel", isThinkingLevel(value) ? value : null);
            }}
          >
            <option value="">默认（跟随全局设置）</option>
            {THINKING_LEVELS.map((level) => (
              <option key={level} value={level}>
                {THINKING_LABELS[level]}
              </option>
            ))}
          </Select>
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup title="能力">
        <SettingsRow label="联网搜索与读取网页">
          <Switch
            checked={form.capabilities.web}
            onChange={(value) =>
              update("capabilities", { ...form.capabilities, web: value })
            }
            label="联网搜索与读取网页"
          />
        </SettingsRow>
        <SettingsRow label="生成图片">
          <Switch
            checked={form.capabilities.image}
            onChange={(value) =>
              update("capabilities", { ...form.capabilities, image: value })
            }
            label="生成图片"
          />
        </SettingsRow>
        <SettingsRow
          label="在服务器上读写文件和执行命令"
          description="危险命令会先请你确认"
        >
          <Switch
            checked={form.capabilities.shell}
            onChange={(value) =>
              update("capabilities", { ...form.capabilities, shell: value })
            }
            label="在服务器上读写文件和执行命令"
          />
        </SettingsRow>
        {form.capabilities.shell && (hosts.length > 0 || form.machine !== null) && (
          <SettingsRow
            label="在哪台电脑上干活"
            description={
              <>
                可在「
                <Link to={ROUTES.settings.machines} className="settings-key-link">
                  远程电脑
                </Link>
                」添加主机
              </>
            }
          >
            <div className="settings-machine-select-wrapper">
              <Select
                aria-label="在哪台电脑上干活"
                value={form.machine ?? ""}
                disabled={updatingMachine}
                onChange={(event) => void handleMachineChange(event.target.value || null)}
              >
                <option value="">本机</option>
                {hosts.map((host) => (
                  <option key={host.id} value={host.id}>
                    {host.name}
                  </option>
                ))}
              </Select>
              {updatingMachine && <Spinner size={14} />}
            </div>
          </SettingsRow>
        )}
        <SettingsRow label="连接器">
          <Switch
            checked={form.capabilities.mcp}
            onChange={(value) =>
              update("capabilities", { ...form.capabilities, mcp: value })
            }
            label="连接器"
          />
        </SettingsRow>
        <SettingsRow label="记忆">
          <Switch
            checked={form.capabilities.memory}
            onChange={(value) =>
              update("capabilities", { ...form.capabilities, memory: value })
            }
            label="记忆"
          />
        </SettingsRow>
      </SettingsGroup>
      {profile?.preferences.notifyOnProactive === true && (
        <SettingsGroup>
          <SettingsRow label="通知">
            <Switch
              checked={!profile.preferences.mutedBots.includes(bot.id)}
              onChange={(value) => void setNotify(bot.id, value)}
              label="通知"
            />
          </SettingsRow>
        </SettingsGroup>
      )}
      <WakeupsSection botId={bot.id} />
      <button
        type="button"
        className="settings-more-toggle"
        onClick={() => setMoreOpen(!moreOpen)}
        aria-expanded={moreOpen}
      >
        <ChevronRight size={14} aria-hidden="true" className={moreOpen ? "is-open" : undefined} />
        <span>更多设置</span>
      </button>
      {moreOpen && (
        <>
          <SettingsGroup>
            <SettingsRow label="忙碌时收到新消息" description={BUSY_MODES[form.busyMode][1]}>
              <Select
                aria-label="忙碌时收到新消息"
                value={form.busyMode}
                onChange={(event) => update("busyMode", event.target.value as BusyInputMode)}
              >
                {(Object.keys(BUSY_MODES) as BusyInputMode[]).map((mode) => (
                  <option key={mode} value={mode}>
                    {BUSY_MODES[mode][0]}
                  </option>
                ))}
              </Select>
            </SettingsRow>
            <SettingsRow label="免打扰">
              <Switch
                checked={form.quietEnabled}
                onChange={(value) => update("quietEnabled", value)}
                label="免打扰"
              />
            </SettingsRow>
            {form.quietEnabled && (
              <div className="settings-time-row">
                <Field label="开始时间">
                  {(id) => (
                    <TextInput
                      id={id}
                      type="time"
                      value={form.quietStart}
                      onChange={(event) => update("quietStart", event.target.value)}
                    />
                  )}
                </Field>
                <Field label="结束时间">
                  {(id) => (
                    <TextInput
                      id={id}
                      type="time"
                      value={form.quietEnd}
                      onChange={(event) => update("quietEnd", event.target.value)}
                    />
                  )}
                </Field>
              </div>
            )}
          </SettingsGroup>
          <WebhookSection botId={bot.id} />
          <SettingsGroup title="聊天记录">
            <SettingsRow label="导出聊天记录">
              <Button size="sm" variant="secondary" icon={Download} onClick={() => void exportChat()}>
                导出
              </Button>
            </SettingsRow>
          </SettingsGroup>
          <SettingsGroup title="危险操作">
            {onResetConversation && (
              <SettingsRow
                label="清空当前对话"
                description="当前对话会移入归档，长期记忆保留，以后仍可搜索到。"
              >
                <Button
                  size="sm"
                  variant="danger-ghost"
                  icon={Eraser}
                  onClick={() => void resetConversation()}
                >
                  清空对话
                </Button>
              </SettingsRow>
            )}
            <SettingsRow
              label="删除助手"
              description="对话记录会移入归档，助手配置将被删除。"
            >
              <Button
                size="sm"
                variant="danger-ghost"
                icon={Trash2}
                onClick={() => void remove()}
              >
                删除助手
              </Button>
            </SettingsRow>
          </SettingsGroup>
        </>
      )}
      {dirty && (
        <div className="settings-save-bar">
          <span>有未保存的更改</span>
          <Button
            size="sm"
            onClick={() => {
              if (saved) setForm(saved);
            }}
          >
            放弃
          </Button>
          <Button
            size="sm"
            variant="primary"
            loading={saving}
            onClick={() => void save()}
          >
            保存
          </Button>
        </div>
      )}
    </div>
  );
};
