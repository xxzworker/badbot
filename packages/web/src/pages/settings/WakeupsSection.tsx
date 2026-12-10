import React, { useEffect, useState } from "react";
import { AlertCircle, Clock, Pencil, Play, Plus, ScanEye, Trash2 } from "lucide-react";
import type {
  BotId,
  CreateWakeupRequest,
  UpdateWakeupRequest,
  WakeupView,
} from "@pibot/protocol";
import { api } from "../../api/index.js";
import {
  Button,
  EmptyState,
  Field,
  Modal,
  Segmented,
  Select,
  SettingsGroup,
  Spinner,
  Switch,
  TextArea,
  TextInput,
  cx,
  useConfirm,
  useToast,
} from "../../ui/index.js";
import {
  WEEKDAYS,
  datetimeLocalValue,
  formatWakeupRepeat,
  formatWakeupWhen,
  toWakeupAt,
} from "../../utils/wakeupFormat.js";

const DAY_MS = 86_400_000;
const PATROL_NOTE = "看看有没有需要我处理的新情况；没有就保持安静";

type RepeatMode = "none" | "daily" | "workdays" | "custom" | "interval";
type TimeMode = "at" | "in";
type RepeatUnit = "seconds" | "minutes" | "hours" | "days";
const REPEAT_UNITS: Record<RepeatUnit, { ms: number; suffix: string }> = {
  seconds: { ms: 1000, suffix: "s" },
  minutes: { ms: 60_000, suffix: "m" },
  hours: { ms: 3_600_000, suffix: "h" },
  days: { ms: DAY_MS, suffix: "d" },
};

interface WakeupForm {
  name: string;
  note: string;
  timeMode: TimeMode;
  at: string;
  in: string;
  repeat: RepeatMode;
  days: number[];
  everyCount: string;
  everyUnit: RepeatUnit;
  paused: boolean;
}

function defaultForm(timeZone?: string): WakeupForm {
  return {
    name: "",
    note: "",
    timeMode: "at",
    at: datetimeLocalValue(Date.now() + 60 * 60 * 1000, timeZone),
    in: "1h",
    repeat: "none",
    days: [],
    everyCount: "2",
    everyUnit: "hours",
    paused: false,
  };
}

function repeatModeOf(wakeup: WakeupView): RepeatMode {
  if (wakeup.days !== undefined && wakeup.days.length > 0) {
    const sorted = [...wakeup.days].sort((a, b) => a - b);
    if (sorted.length === 7) return "daily";
    const workdays = sorted.length === 5 && sorted.every((day, index) => day === index + 1);
    return workdays ? "workdays" : "custom";
  }
  if (wakeup.repeatMs === undefined) return "none";
  return wakeup.repeatMs === DAY_MS ? "daily" : "interval";
}

function formFromWakeup(wakeup: WakeupView, timeZone: string): WakeupForm {
  const repeat = repeatModeOf(wakeup);
  let everyCount = "2";
  let everyUnit: RepeatUnit = "hours";
  if (wakeup.repeatMs !== undefined && wakeup.repeatMs > 0) {
    if (wakeup.repeatMs % DAY_MS === 0) {
      everyCount = String(wakeup.repeatMs / DAY_MS);
      everyUnit = "days";
    } else if (wakeup.repeatMs % REPEAT_UNITS.hours.ms === 0) {
      everyCount = String(wakeup.repeatMs / REPEAT_UNITS.hours.ms);
      everyUnit = "hours";
    } else {
      everyUnit = wakeup.repeatMs % REPEAT_UNITS.minutes.ms === 0 ? "minutes" : "seconds";
      everyCount = String(wakeup.repeatMs / REPEAT_UNITS[everyUnit].ms);
    }
  }
  return {
    name: wakeup.name ?? "",
    note: wakeup.note,
    timeMode: "at",
    at: datetimeLocalValue(wakeup.at, timeZone),
    in: "1h",
    repeat,
    days: wakeup.days !== undefined ? [...wakeup.days].sort((a, b) => a - b) : [],
    everyCount,
    everyUnit,
    paused: wakeup.paused === true,
  };
}

interface WakeupsSectionProps {
  botId: BotId;
  /** The page or drawer around it is already titled 定时任务: one card with the list and the add rows. */
  compact?: boolean;
}

// The bot owns the editor and pending requests, including when a drawer reuses this component.
export const WakeupsSection: React.FC<WakeupsSectionProps> = (props) => <BotWakeupsSection key={props.botId} {...props} />;

const BotWakeupsSection: React.FC<WakeupsSectionProps> = ({ botId, compact = false }) => {
  const toast = useToast();
  const confirm = useConfirm();
  const [wakeups, setWakeups] = useState<WakeupView[]>([]);
  const [loading, setLoading] = useState(true);
  const [timeZone, setTimeZone] = useState<string>();
  const [error, setError] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<WakeupView | null>(null);
  const [originalAt, setOriginalAt] = useState<string | null>(null);
  const [form, setForm] = useState<WakeupForm>(defaultForm);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const [result, timezone] = await Promise.all([api.getWakeups(botId), api.getTimezone()]);
      setWakeups(result.wakeups);
      setTimeZone(timezone.timezone);
      setError(null);
    } catch (reason) {
      setTimeZone(undefined);
      setError(reason instanceof Error ? reason.message : "无法加载定时任务");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [botId]);

  const update = <K extends keyof WakeupForm>(key: K, value: WakeupForm[K]) =>
    setForm((current) => ({ ...current, [key]: value }));

  const openCreate = (preset: boolean) => {
    if (timeZone === undefined || loading) return;
    const next = defaultForm(timeZone);
    if (preset) {
      next.name = "定时巡检";
      next.note = PATROL_NOTE;
      next.timeMode = "in";
      next.in = "1h";
      next.repeat = "interval";
      next.everyCount = "2";
      next.everyUnit = "hours";
      next.paused = true;
    }
    setEditing(null);
    setOriginalAt(null);
    setForm(next);
    setFormError(null);
    setDialogOpen(true);
  };

  const openEdit = (wakeup: WakeupView) => {
    if (timeZone === undefined || loading) return;
    const next = formFromWakeup(wakeup, timeZone);
    setEditing(wakeup);
    setOriginalAt(next.at);
    setForm(next);
    setFormError(null);
    setDialogOpen(true);
  };

  /** Builds the repeat fields for both POST and PATCH. */
  const repeatFields = (): Pick<CreateWakeupRequest, "every" | "days"> | null => {
    if (form.repeat === "none") return {};
    if (form.repeat === "daily") {
      // 每天 is a calendar day, not a fixed 24 hours, so it follows the wall clock
      // across DST; that only works from a clock time, a relative start stays an interval.
      return form.timeMode === "at" ? { days: "1-7" } : { every: "1d" };
    }
    if (form.repeat === "workdays" || form.repeat === "custom") {
      const days =
        form.repeat === "workdays"
          ? [1, 2, 3, 4, 5]
          : [...new Set(form.days)].sort((a, b) => a - b);
      if (days.length === 0) {
        setFormError("请选择至少一个星期");
        return null;
      }
      return { days: days.join(",") };
    }
    const count = Number(form.everyCount);
    if (!Number.isInteger(count) || count < 1) {
      setFormError("重复间隔必须是大于 0 的整数");
      return null;
    }
    return { every: `${String(count)}${REPEAT_UNITS[form.everyUnit].suffix}` };
  };

  const timeFields = (): Pick<CreateWakeupRequest, "at" | "in"> | null => {
    if (form.timeMode === "in") {
      const value = form.in.trim();
      if (!/^\d+\s*[mhd]$/.test(value)) {
        setFormError("请填写时长，例如 30m、2h、1d");
        return null;
      }
      return { in: value };
    }
    if (form.at === "") {
      setFormError("请选择时间");
      return null;
    }
    return { at: toWakeupAt(form.at) };
  };

  const submit = async () => {
    if (timeZone === undefined) return;
    const note = form.note.trim();
    if (note === "") {
      setFormError("请填写提示词");
      return;
    }
    if (
      (form.repeat === "workdays" || form.repeat === "custom") &&
      form.timeMode !== "at"
    ) {
      setFormError("按星期重复需要选择具体时间");
      return;
    }
    const repeat = repeatFields();
    if (repeat === null) return;
    setSaving(true);
    setFormError(null);
    try {
      if (editing !== null) {
        const patch: UpdateWakeupRequest = {
          note,
          paused: form.paused,
          ...(form.name.trim() !== "" ? { name: form.name.trim() } : {}),
          every: repeat.every ?? null,
          days: repeat.days ?? null,
        };
        if (form.timeMode === "in") {
          const time = timeFields();
          if (time === null || time.in === undefined) return;
          patch.in = time.in;
        } else if (form.at !== originalAt) {
          patch.at = toWakeupAt(form.at);
        }
        await api.updateWakeup(botId, editing.id, patch);
        toast.success("定时任务已保存");
      } else {
        const time = timeFields();
        if (time === null) return;
        const request: CreateWakeupRequest = {
          note,
          paused: form.paused,
          ...(form.name.trim() !== "" ? { name: form.name.trim() } : {}),
          ...time,
          ...repeat,
        };
        await api.createWakeup(botId, request);
        toast.success("定时任务已创建");
      }
      setDialogOpen(false);
      await load();
    } catch (reason) {
      setFormError(reason instanceof Error ? reason.message : "保存定时任务失败");
    } finally {
      setSaving(false);
    }
  };

  const togglePaused = async (wakeup: WakeupView) => {
    try {
      await api.updateWakeup(botId, wakeup.id, { paused: wakeup.paused !== true });
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "更新定时任务失败");
    }
  };

  const runTest = async (wakeup: WakeupView) => {
    setTestingId(wakeup.id);
    setError(null);
    try {
      await api.testWakeup(botId, wakeup.id);
      toast.success("已试跑，助手会按这条定时任务跑一次");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "试跑失败");
    } finally {
      setTestingId(null);
    }
  };

  const remove = async (wakeup: WakeupView) => {
    const ok = await confirm({
      title: "删除这条定时任务？",
      description: "删除后不会再在这个时间跑。",
      confirmLabel: "删除",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteWakeup(botId, wakeup.id);
      toast.success("定时任务已删除");
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "删除定时任务失败");
    }
  };

  // One patrol is enough: once it exists, the shortcut that makes another one goes away.
  const hasPatrol = wakeups.some((wakeup) => wakeup.note === PATROL_NOTE);

  const list = loading ? (
    <div className="settings-loading">
      <Spinner size={14} />
      <span>正在加载定时任务…</span>
    </div>
  ) : wakeups.length === 0 ? (
    <EmptyState
      compact
      title="还没有定时任务"
      description={
        compact
          ? "到点后助手会按提示词跑一次，结果发回对话，不需要你在线。"
          : "可以让助手到点后检查事情，或者用「定时巡检」先建一条。"
      }
    />
  ) : (
    <ul className="settings-wakeup-list">
      {wakeups.map((wakeup) => {
        const repeat = formatWakeupRepeat(wakeup);
        const name = wakeup.name?.trim() ?? "";
        const title = name !== "" ? name : wakeup.note;
        const paused = wakeup.paused === true;
        return (
          <li key={wakeup.id} className={cx("settings-wakeup-row", paused && "is-paused")}>
            <div className="settings-wakeup-head">
              {/* The row itself opens the editor; 试跑 and 删除 live there too. */}
              <button type="button" className="settings-wakeup-open" disabled={timeZone === undefined || loading} onClick={() => openEdit(wakeup)}>
                <span className="settings-wakeup-title">{title}</span>
                <span className="settings-wakeup-when">
                  <Clock size={13} className="settings-wakeup-clock-icon" aria-hidden="true" />
                  <span className="settings-wakeup-time">{timeZone !== undefined && formatWakeupWhen(wakeup.at, Date.now(), timeZone)}</span>
                  {repeat !== null && <span>· {repeat}</span>}
                  {paused && <span>· 已暂停</span>}
                </span>
                {name !== "" && <span className="settings-wakeup-note">{wakeup.note}</span>}
              </button>
              <Switch checked={!paused} label={`${title} 开关`} onChange={() => void togglePaused(wakeup)} />
            </div>
            {wakeup.lastError !== undefined && wakeup.lastError !== "" && (
              <div className="settings-wakeup-error" role="alert">
                <AlertCircle size={13} className="settings-wakeup-error-icon" aria-hidden="true" />
                <span>
                  上次失败
                  {wakeup.lastErrorAt !== undefined && timeZone !== undefined ? ` (${formatWakeupWhen(wakeup.lastErrorAt, Date.now(), timeZone)})` : ""}：
                  {wakeup.lastError}
                </span>
              </div>
            )}
            {wakeup.lastResult !== undefined && wakeup.lastResult !== "" && (
              <p className="settings-wakeup-result">
                {wakeup.lastFiredAt !== undefined && timeZone !== undefined && `上次 ${formatWakeupWhen(wakeup.lastFiredAt, Date.now(), timeZone)}：`}
                {wakeup.lastResult}
              </p>
            )}
            {/* With a pointer the actions stay in reach on the row; phones use the editor. */}
            <div className="settings-wakeup-actions">
              <Button
                size="sm"
                variant="ghost"
                icon={Play}
                loading={testingId === wakeup.id}
                onClick={() => void runTest(wakeup)}
                aria-label={`试跑定时任务 ${title}`}
              >
                试跑
              </Button>
              <Button size="sm" variant="ghost" icon={Pencil} disabled={timeZone === undefined || loading} onClick={() => openEdit(wakeup)} aria-label={`编辑定时任务 ${title}`}>
                编辑
              </Button>
              <Button
                size="sm"
                variant="danger-ghost"
                icon={Trash2}
                onClick={() => void remove(wakeup)}
                aria-label={`删除定时任务 ${title}`}
              >
                删除
              </Button>
            </div>
          </li>
        );
      })}
    </ul>
  );

  const addRows = (className?: string) => (
    <div className={cx("settings-wakeup-add", className)}>
      <button type="button" className="settings-wakeup-add__row" disabled={timeZone === undefined || loading} onClick={() => openCreate(false)}>
        <Plus size={18} aria-hidden="true" />
        <span>新建定时任务</span>
      </button>
      {!hasPatrol && (
        <button type="button" className="settings-wakeup-add__row" disabled={timeZone === undefined || loading} onClick={() => openCreate(true)}>
          <ScanEye size={18} aria-hidden="true" />
          <span>定时巡检</span>
          <em>每 2 小时看一眼，没事不打扰</em>
        </button>
      )}
    </div>
  );

  const errorLine = error !== null && (
    <p className="settings-inline-error" role="alert">
      {error}
      <Button size="sm" onClick={() => void load()}>重试</Button>
    </p>
  );

  return (
    <section className={cx("settings-wakeups", compact && "is-compact")} id="wakeups">
      {compact ? (
        // A page or drawer that is already titled 定时任务: the list, then the ways to add one, in one card.
        <>
          {errorLine}
          <div className="settings-wakeup-card">
            {list}
            {addRows()}
          </div>
        </>
      ) : (
        <SettingsGroup
          title="定时任务"
          actions={
            <div className="settings-row-actions">
              {!hasPatrol && (
                <Button size="sm" disabled={timeZone === undefined || loading} onClick={() => openCreate(true)}>
                  定时巡检
                </Button>
              )}
              <Button size="sm" variant="primary" icon={Plus} disabled={timeZone === undefined || loading} onClick={() => openCreate(false)}>
                新建定时任务
              </Button>
            </div>
          }
        >
          {errorLine}
          {list}
          {/* Phones add from rows under the list, like the compact card; the header buttons are for pointers. */}
          {addRows("settings-wakeup-add--phone")}
        </SettingsGroup>
      )}

      <Modal
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        title={editing === null ? "新建定时任务" : "编辑定时任务"}
        className="settings-wakeup-dialog"
        footer={
          <>
            {editing !== null && (
              <span className="settings-wakeup-dialog-tools">
                <Button
                  variant="danger-ghost"
                  icon={Trash2}
                  onClick={() => {
                    setDialogOpen(false);
                    void remove(editing);
                  }}
                >
                  删除
                </Button>
                <Button variant="ghost" icon={Play} loading={testingId === editing.id} onClick={() => void runTest(editing)}>
                  试跑
                </Button>
              </span>
            )}
            <Button onClick={() => setDialogOpen(false)}>取消</Button>
            <Button variant="primary" loading={saving} onClick={() => void submit()}>
              {editing === null ? "创建" : "保存"}
            </Button>
          </>
        }
      >
        <div className="settings-form-stack">
          {formError !== null && (
            <p className="settings-inline-error" role="alert">
              {formError}
            </p>
          )}
          <Field label="名称" hint="可选。不填就用提示词前几个字。">
            {(id, describedBy) => (
              <TextInput
                id={id}
                value={form.name}
                onChange={(event) => update("name", event.target.value)}
                aria-describedby={describedBy}
                placeholder="例如：检查部署"
              />
            )}
          </Field>
          <Field label="提示词" hint="写清楚到点后要做什么，例如「看看有没有新邮件」。">
            {(id, describedBy) => (
              <TextArea
                id={id}
                rows={3}
                value={form.note}
                onChange={(event) => update("note", event.target.value)}
                aria-describedby={describedBy}
                placeholder="例如：检查昨天的部署结果，有问题就告诉我"
              />
            )}
          </Field>
          <div>
            <p className="ui-field__label">时间</p>
            <Segmented
              label="时间方式"
              value={form.timeMode}
              options={[
                { value: "at", label: "指定时间" },
                { value: "in", label: "多久后" },
              ]}
              onChange={(value) => update("timeMode", value as TimeMode)}
            />
          </div>
          {form.timeMode === "at" ? (
            <Field label="具体时间" hint={`服务器时区：${timeZone ?? ""}`} className="settings-wakeup-time-field">
              {(id, describedBy) => (
                <TextInput
                  id={id}
                  aria-describedby={describedBy}
                  type="datetime-local"
                  value={form.at}
                  onChange={(event) => update("at", event.target.value)}
                />
              )}
            </Field>
          ) : (
            <Field label="多久后" hint="例如 30m、2h、1d。" className="settings-wakeup-time-field">
              {(id, describedBy) => (
                <TextInput
                  id={id}
                  value={form.in}
                  onChange={(event) => update("in", event.target.value)}
                  aria-describedby={describedBy}
                  placeholder="例如：2h"
                />
              )}
            </Field>
          )}
          <Field label="重复">
            {(id) => (
              <Select
                id={id}
                value={form.repeat}
                onChange={(event) => update("repeat", event.target.value as RepeatMode)}
              >
                <option value="none">不重复</option>
                <option value="daily">每天</option>
                <option value="workdays">工作日</option>
                <option value="custom">自选星期</option>
                <option value="interval">每隔…</option>
              </Select>
            )}
          </Field>
          {form.repeat === "custom" && (
            <div>
              <p className="ui-field__label">星期</p>
              <div className="settings-weekday-picker">
                {WEEKDAYS.map((day) => {
                  const selected = form.days.includes(day.value);
                  return (
                    <button
                      key={day.value}
                      type="button"
                      className={`settings-weekday${selected ? " is-selected" : ""}`}
                      aria-pressed={selected}
                      onClick={() =>
                        update(
                          "days",
                          selected
                            ? form.days.filter((value) => value !== day.value)
                            : [...form.days, day.value],
                        )
                      }
                    >
                      {day.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {form.repeat === "interval" && (
            <div className="settings-form-grid">
              <Field label="每隔">
                {(id) => (
                  <TextInput
                    id={id}
                    type="number"
                    min={1}
                    value={form.everyCount}
                    onChange={(event) => update("everyCount", event.target.value)}
                  />
                )}
              </Field>
              <Field label="单位">
                {(id) => (
                  <Select
                    id={id}
                    value={form.everyUnit}
                    onChange={(event) => update("everyUnit", event.target.value as RepeatUnit)}
                  >
                    <option value="seconds">秒</option>
                    <option value="minutes">分钟</option>
                    <option value="hours">小时</option>
                    <option value="days">天</option>
                  </Select>
                )}
              </Field>
            </div>
          )}
          <div className="settings-paused-toggle">
            <div className="settings-paused-toggle__text">
              <span className="settings-paused-toggle__label">{editing === null ? "创建后先暂停" : "暂停"}</span>
              <span className="settings-muted">暂停的任务留在列表里，到点也不会跑。</span>
            </div>
            <Switch
              checked={form.paused}
              label={editing === null ? "创建后先暂停" : "暂停"}
              onChange={(value) => update("paused", value)}
            />
          </div>
        </div>
      </Modal>
    </section>
  );
};
