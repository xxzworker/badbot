import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ChartNoAxesColumn } from "lucide-react";
import { type ModelOption, type UsageRow } from "@pibot/protocol";
import { api } from "../../api/index.js";
import { EmptyState, Segmented, type SegmentedOption, SettingsGroup, SettingsHeader } from "../../ui/index.js";
import { SettingsLoadError } from "./SettingsShared.js";
import {
  compactCount,
  daysAgoDateString,
  filterUsageByPeriod,
  formatCost,
  groupUsage,
  hasMissingCost,
  hitRate,
  localDateString,
  monthStartDateString,
  sumUsage,
  usageByDay,
  type UsageGroup,
  type UsagePeriod,
} from "./usageSummary.js";

const tokensOf = (group: UsageGroup) => group.prompt + group.output;

const PERIOD_OPTIONS: ReadonlyArray<SegmentedOption<UsagePeriod>> = [
  { value: "today", label: "今天" },
  { value: "yesterday", label: "昨天" },
  { value: "7", label: "近 7 天" },
  { value: "month", label: "本月" },
  { value: "30", label: "近 30 天" },
];

/** Rows of name + share bar + value, biggest first. */
const UsageBars: React.FC<{ groups: UsageGroup[]; label: (key: string) => string }> = ({ groups, label }) => {
  const max = Math.max(1, ...groups.map(tokensOf));
  return (
    <ul className="usage-bars">
      {groups.map((group) => (
        <li key={group.key} className="usage-bars__item">
          <div className="usage-bars__line">
            <span className="usage-bars__name">{label(group.key)}</span>
            <span className="usage-bars__value">
              {[tokensOf(group) > 0 && compactCount(tokensOf(group)), group.images > 0 && `生图 ${compactCount(group.images)} 张`]
                .filter(Boolean)
                .join(" · ") || "—"}
              {group.cost > 0 && <> · {formatCost(group.cost)}</>}
            </span>
          </div>
          <div className="usage-bars__track" aria-hidden="true">
            <span style={{ width: `${Math.max(2, (tokensOf(group) / max) * 100)}%` }} />
          </div>
          {(group.turns > 0 || tokensOf(group) > 0) && (
            <div className="usage-bars__sub">
              {group.turns} 轮 · 输入 {compactCount(group.prompt)} · 输出 {compactCount(group.output)}
            </div>
          )}
        </li>
      ))}
    </ul>
  );
};

const DayBars: React.FC<{
  days: UsageGroup[];
  todayKey: string;
  yesterdayKey: string;
}> = ({ days, todayKey, yesterdayKey }) => {
  const max = Math.max(1, ...days.map(tokensOf));
  const short = (date: string) => date.slice(5);
  return (
    <div className="usage-days">
      <div className="usage-days__bars">
        {days.map((day) => {
          const isToday = day.key === todayKey;
          const isYesterday = day.key === yesterdayKey;
          const label = isToday ? "今天" : isYesterday ? "昨天" : day.key;
          const tokens = tokensOf(day);
          return (
            <span
              key={day.key}
              className={`usage-days__bar${isToday ? " is-today" : ""}${isYesterday ? " is-yesterday" : ""}`}
              title={`${label} (${day.key})${tokens > 0 ? ` · ${compactCount(tokens)} Token` : ""}${day.images > 0 ? ` · 生图 ${compactCount(day.images)} 张` : ""} · ${day.turns} 轮${day.cost > 0 ? ` · ${formatCost(day.cost)}` : ""}`}
            >
              <span style={{ height: `${tokens === 0 ? 0 : Math.max(4, (tokens / max) * 100)}%` }} />
            </span>
          );
        })}
      </div>
      <div className="usage-days__axis">
        <span>{short(days[0]?.key ?? "")}</span>
        <span>{days[days.length - 1]?.key === todayKey ? "今天" : short(days[days.length - 1]?.key ?? "")}</span>
      </div>
    </div>
  );
};

export const UsageSettingsPage: React.FC = () => {
  const [period, setPeriod] = useState<UsagePeriod>("7");
  const [allRows, setAllRows] = useState<UsageRow[]>([]);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [botNames, setBotNames] = useState<Map<string, string>>(new Map());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [now, setNow] = useState(() => Date.now());
  const [timeZone, setTimeZone] = useState<string>();
  const todayKey = useMemo(() => localDateString(now, timeZone), [now, timeZone]);
  const yesterdayKey = useMemo(() => daysAgoDateString(1, now, timeZone), [now, timeZone]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      // The server records rows by its configured calendar date, including the current month.
      const [usage, modelResult, timezone] = await Promise.all([api.getUsage(35), api.getModels(true), api.getTimezone()]);
      setAllRows(usage.rows);
      setModels(modelResult.models);
      setTimeZone(timezone.timezone);
      setNow(timezone.serverTime);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法加载用量");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    // Names are a nicety: without them the list falls back to the bot id.
    api
      .getBots()
      .then(({ bots }) => setBotNames(new Map(bots.map((bot) => [bot.id, bot.name]))))
      .catch(() => undefined);
  }, []);

  const rows = useMemo(() => filterUsageByPeriod(allRows, period, now, timeZone), [allRows, period, now, timeZone]);
  const totals = useMemo(() => sumUsage(rows), [rows]);
  const missingCost = useMemo(() => hasMissingCost(rows), [rows]);
  // the pictures card shows only for someone who makes pictures
  const madePictures = useMemo(() => allRows.some((row) => row.images > 0), [allRows]);
  const yesterdayTotals = useMemo(() => {
    const yesterdayRows = filterUsageByPeriod(allRows, "yesterday", now, timeZone);
    return sumUsage(yesterdayRows);
  }, [allRows, now, timeZone]);

  const byModel = useMemo(() => groupUsage(rows, (row) => row.model), [rows]);
  const byBot = useMemo(() => groupUsage(rows, (row) => row.botId), [rows]);
  const byDay = useMemo(() => {
    if (period === "7") {
      return usageByDay(rows, daysAgoDateString(6, now, timeZone), todayKey);
    }
    if (period === "30") {
      return usageByDay(rows, daysAgoDateString(29, now, timeZone), todayKey);
    }
    if (period === "month") {
      return usageByDay(rows, monthStartDateString(now, timeZone), todayKey);
    }
    return usageByDay(rows);
  }, [rows, period, now, todayKey, timeZone]);

  // Each model by its own name: the two offline models used to read the same, so one day
  // looked like two identical rows.
  const modelNames = useMemo(() => new Map(models.map((model) => [model.id, model.name || model.id])), [models]);

  const emptyTitle = useMemo(() => {
    switch (period) {
      case "today":
        return "今天还没有用量";
      case "yesterday":
        return "昨天没有用量记录";
      case "month":
        return "本月还没有用量";
      default:
        return "这段时间还没有用量";
    }
  }, [period]);

  return (
    <div className="settings-content">
      <SettingsHeader
        title="用量与账单"
        actions={
          <Segmented<UsagePeriod>
            label="统计周期"
            value={period}
            options={PERIOD_OPTIONS}
            onChange={setPeriod}
          />
        }
      />
      {loading ? (
        <div className="usage-cards" aria-busy="true">
          {[0, 1, 2].map((index) => (
            <div key={index} className="usage-card usage-card--skeleton" />
          ))}
        </div>
      ) : error !== null ? (
        <SettingsLoadError message={error} onRetry={() => void load()} />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={ChartNoAxesColumn}
          title={emptyTitle}
          description="助手开始对话后，这里会显示 Token 和费用。"
        />
      ) : (
        <>
          <div className="usage-cards">
            <div className="usage-card">
              <span>对话轮次</span>
              <strong>{totals.turns.toLocaleString()}</strong>
              {period === "today" && (
                <small>昨日 {yesterdayTotals.turns.toLocaleString()} 轮</small>
              )}
              {period === "yesterday" && (
                <small>昨天全天轮次</small>
              )}
            </div>
            <div className="usage-card">
              <span>Token</span>
              <strong>{totals.prompt + totals.output > 0 ? compactCount(totals.prompt + totals.output) : "—"}</strong>
              {totals.prompt + totals.output > 0 && (
                <small>
                  缓存命中 {hitRate(totals.cacheRead, totals.prompt)}
                  {totals.cacheRead > 0 && ` · 节省 ${compactCount(totals.cacheRead)}`}
                </small>
              )}
            </div>
            {madePictures && (
              <div className="usage-card">
                <span>生成图片</span>
                <strong>{totals.images.toLocaleString()} 张</strong>
                {period === "today" && <small>昨日 {yesterdayTotals.images.toLocaleString()} 张</small>}
              </div>
            )}
            <div className="usage-card">
              <span>预估费用</span>
              <strong>{formatCost(totals.cost)}</strong>
              {period === "today" ? (
                <small>
                  昨日 {formatCost(yesterdayTotals.cost)}
                  {missingCost ? " · 含未计价" : ""}
                </small>
              ) : missingCost ? (
                <small title="部分模型没有内嵌定价，费用仅统计已知价格的模型">含未计价模型</small>
              ) : null}
            </div>
          </div>
          {byDay.length > 1 && (
            <SettingsGroup title="每日 Token" defaultOpen>
              <DayBars days={byDay} todayKey={todayKey} yesterdayKey={yesterdayKey} />
            </SettingsGroup>
          )}
          <SettingsGroup title="按模型" defaultOpen>
            <UsageBars groups={byModel} label={(id) => modelNames.get(id) ?? id} />
          </SettingsGroup>
          {byBot.length > 1 && (
            <SettingsGroup title="按助手" defaultOpen>
              <UsageBars groups={byBot} label={(id) => botNames.get(id) ?? id} />
            </SettingsGroup>
          )}
        </>
      )}
    </div>
  );
};
