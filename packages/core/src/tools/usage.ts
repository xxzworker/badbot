import type { DatabaseSync } from "node:sqlite";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { UsageRow } from "@pibot/protocol";
import { Type } from "typebox";
import { daysAgoDate, UsageRepo } from "../store/usage-repo.js";
import { textToolResult } from "./result.js";

export const USAGE_TOOL_NAME = "usage";
export const USAGE_DEFAULT_DAYS = 30;
export const USAGE_MAX_DAYS = 90;

export const usageSchema = Type.Object({
  days: Type.Optional(
    Type.Integer({
      description: "查询天数，默认 30，最大 90",
      minimum: 1,
      maximum: USAGE_MAX_DAYS,
    }),
  ),
});

export interface UsageToolDeps {
  /** Usage query layer; provides rows on or after fromDate (YYYY-MM-DD). */
  usage?: {
    listSince(fromDate: string): UsageRow[];
  };
  /** Fallback database handle to construct UsageRepo if usage repo is omitted. */
  store?: DatabaseSync;
  /** Injectable clock (epoch ms). Default: Date.now */
  now?: () => number;
}

export interface UsageItemAggregate {
  botId: string;
  model: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheTokens: number;
  costUsd: number;
  missingCost: boolean;
}

export interface UsageDailyAggregate {
  date: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheTokens: number;
  costUsd: number;
  hasMissingCost: boolean;
  items: UsageItemAggregate[];
}

export interface UsageGroupAggregate {
  key: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheTokens: number;
  costUsd: number;
  missingCost: boolean;
}

export interface UsageTotalAggregate {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheTokens: number;
  costUsd: number;
  hasMissingCost: boolean;
}

function formatNumber(num: number): string {
  return num.toLocaleString("en-US");
}

function formatCost(costUsd: number): string {
  if (costUsd === 0) return "$0.0000";
  if (costUsd < 0.0001) return `$${costUsd.toFixed(6)}`;
  return `$${costUsd.toFixed(4)}`;
}

function roundCost(val: number): number {
  return Math.round(val * 1e6) / 1e6;
}

function hasTokens(row: Pick<UsageRow, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">): boolean {
  return (
    row.inputTokens > 0 ||
    row.outputTokens > 0 ||
    row.cacheReadTokens > 0 ||
    row.cacheWriteTokens > 0
  );
}

function isCostMissing(
  row: Pick<UsageRow, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "costUsd">,
): boolean {
  return row.costUsd === 0 && hasTokens(row);
}

function renderUsageReport(options: {
  days: number;
  fromDate: string;
  toDate: string;
  daily: UsageDailyAggregate[];
  total: UsageTotalAggregate;
  byModel: UsageGroupAggregate[];
  byBot: UsageGroupAggregate[];
}): string {
  const { days, fromDate, toDate, daily, total, byModel, byBot } = options;
  if (daily.length === 0) {
    return [
      `查询周期：近 ${String(days)} 天（${fromDate} 至 ${toDate}）`,
      "暂无用量记录。",
    ].join("\n");
  }

  const lines: string[] = [
    `查询周期：近 ${String(days)} 天（${fromDate} 至 ${toDate}）`,
    "",
    "【按天汇总】",
  ];

  for (const day of daily) {
    const costLabel = day.hasMissingCost
      ? day.costUsd > 0
        ? `${formatCost(day.costUsd)}（部分模型缺价格数据）`
        : `${formatCost(day.costUsd)}（缺价格数据）`
      : formatCost(day.costUsd);

    if (day.items.length === 1 && day.items[0] !== undefined) {
      const item = day.items[0];
      lines.push(
        `- ${day.date}：${formatNumber(day.turns)} 轮 | 输入 ${formatNumber(day.inputTokens)} | 输出 ${formatNumber(day.outputTokens)} | 缓存 ${formatNumber(day.cacheTokens)}（读取 ${formatNumber(day.cacheReadTokens)}，写入 ${formatNumber(day.cacheWriteTokens)}）| 费用 ${costLabel}（助手：${item.botId}，模型：${item.model}）`,
      );
    } else {
      lines.push(
        `- ${day.date}：${formatNumber(day.turns)} 轮 | 输入 ${formatNumber(day.inputTokens)} | 输出 ${formatNumber(day.outputTokens)} | 缓存 ${formatNumber(day.cacheTokens)}（读取 ${formatNumber(day.cacheReadTokens)}，写入 ${formatNumber(day.cacheWriteTokens)}）| 费用 ${costLabel}`,
      );
      for (const item of day.items) {
        const itemCostLabel = item.missingCost
          ? `${formatCost(item.costUsd)}（缺价格数据）`
          : formatCost(item.costUsd);
        lines.push(
          `  · [${item.botId}] ${item.model}：${formatNumber(item.turns)} 轮 | 输入 ${formatNumber(item.inputTokens)} | 输出 ${formatNumber(item.outputTokens)} | 缓存 ${formatNumber(item.cacheTokens)}（读取 ${formatNumber(item.cacheReadTokens)}，写入 ${formatNumber(item.cacheWriteTokens)}）| 费用 ${itemCostLabel}`,
        );
      }
    }
  }

  lines.push("");
  lines.push("【总计】");
  lines.push(`- 统计天数：${String(days)} 天（有记录天数：${String(daily.length)} 天）`);
  lines.push(`- 轮次总计：${formatNumber(total.turns)} 轮`);
  lines.push(`- 输入 Token 总计：${formatNumber(total.inputTokens)}`);
  lines.push(`- 输出 Token 总计：${formatNumber(total.outputTokens)}`);
  lines.push(
    `- 缓存 Token 总计：${formatNumber(total.cacheTokens)}（读取 ${formatNumber(total.cacheReadTokens)}，写入 ${formatNumber(total.cacheWriteTokens)}）`,
  );

  const totalCostLabel = total.hasMissingCost
    ? total.costUsd > 0
      ? `${formatCost(total.costUsd)}（注：部分调用缺少价格数据，报表记为 $0.0000，未做估算）`
      : `${formatCost(total.costUsd)}（注：调用均缺少价格数据，报表记为 $0.0000，未做估算）`
    : `${formatCost(total.costUsd)}（数据直接来自报表记录）`;
  lines.push(`- 费用总计：${totalCostLabel}`);

  if (byModel.length > 0) {
    lines.push("");
    lines.push("【花费分布·按模型】");
    for (const m of byModel) {
      const costLabel = m.missingCost
        ? m.costUsd > 0
          ? `${formatCost(m.costUsd)}（部分调用缺价格数据）`
          : `${formatCost(m.costUsd)}（缺价格数据）`
        : formatCost(m.costUsd);
      lines.push(
        `- ${m.key}：${formatNumber(m.turns)} 轮 | 输入 ${formatNumber(m.inputTokens)} | 输出 ${formatNumber(m.outputTokens)} | 缓存 ${formatNumber(m.cacheTokens)}（读取 ${formatNumber(m.cacheReadTokens)}，写入 ${formatNumber(m.cacheWriteTokens)}）| 费用 ${costLabel}`,
      );
    }
  }

  if (byBot.length > 0) {
    lines.push("");
    lines.push("【花费分布·按助手】");
    for (const b of byBot) {
      const costLabel = b.missingCost
        ? b.costUsd > 0
          ? `${formatCost(b.costUsd)}（部分模型缺价格数据）`
          : `${formatCost(b.costUsd)}（缺价格数据）`
        : formatCost(b.costUsd);
      lines.push(
        `- ${b.key}：${formatNumber(b.turns)} 轮 | 输入 ${formatNumber(b.inputTokens)} | 输出 ${formatNumber(b.outputTokens)} | 缓存 ${formatNumber(b.cacheTokens)}（读取 ${formatNumber(b.cacheReadTokens)}，写入 ${formatNumber(b.cacheWriteTokens)}）| 费用 ${costLabel}`,
      );
    }
  }

  return lines.join("\n");
}

export function createUsageTool(deps: UsageToolDeps): ToolDefinition {
  const usageRepo = deps.usage ?? (deps.store !== undefined ? new UsageRepo(deps.store) : undefined);
  if (usageRepo === undefined) {
    throw new Error("createUsageTool requires either usage repo or store database");
  }

  return defineTool({
    name: USAGE_TOOL_NAME,
    label: "用量统计",
    description:
      "查询历史模型用量与费用统计（轮次、输入/输出/缓存 Token、费用），按天汇总并给出总计与分布。用户问花了多少、哪个机器人或模型费钱时就用它："
      + "数字照报表说，缺价格就直说缺，不估算、不编造；回答里也别提这个工具的名字。",
    parameters: usageSchema,
    async execute(_toolCallId, params) {
      const rawDays = params.days ?? USAGE_DEFAULT_DAYS;
      if (
        typeof rawDays !== "number" ||
        !Number.isInteger(rawDays) ||
        rawDays < 1 ||
        rawDays > USAGE_MAX_DAYS
      ) {
        throw new Error(`天数需在 1 到 ${String(USAGE_MAX_DAYS)} 之间；默认 30 天就不用传 days`);
      }
      const days = rawDays;

      const clockNow = deps.now !== undefined ? deps.now() : Date.now();
      const fromDate = daysAgoDate(days - 1, clockNow);
      const toDate = daysAgoDate(0, clockNow);

      const rows = usageRepo.listSince(fromDate);

      // Aggregate totals
      let totalTurns = 0;
      let totalInputTokens = 0;
      let totalOutputTokens = 0;
      let totalCacheReadTokens = 0;
      let totalCacheWriteTokens = 0;
      let totalCostUsd = 0;
      let totalHasMissingCost = false;

      // Group by date
      const dailyMap = new Map<string, UsageDailyAggregate>();
      // Group by model
      const modelMap = new Map<string, UsageGroupAggregate>();
      // Group by bot
      const botMap = new Map<string, UsageGroupAggregate>();

      for (const row of rows) {
        const missing = isCostMissing(row);
        const cacheTokens = row.cacheReadTokens + row.cacheWriteTokens;

        totalTurns += row.turns;
        totalInputTokens += row.inputTokens;
        totalOutputTokens += row.outputTokens;
        totalCacheReadTokens += row.cacheReadTokens;
        totalCacheWriteTokens += row.cacheWriteTokens;
        totalCostUsd = roundCost(totalCostUsd + row.costUsd);
        if (missing) totalHasMissingCost = true;

        // Daily
        let day = dailyMap.get(row.date);
        if (day === undefined) {
          day = {
            date: row.date,
            turns: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            cacheTokens: 0,
            costUsd: 0,
            hasMissingCost: false,
            items: [],
          };
          dailyMap.set(row.date, day);
        }
        day.turns += row.turns;
        day.inputTokens += row.inputTokens;
        day.outputTokens += row.outputTokens;
        day.cacheReadTokens += row.cacheReadTokens;
        day.cacheWriteTokens += row.cacheWriteTokens;
        day.cacheTokens += cacheTokens;
        day.costUsd = roundCost(day.costUsd + row.costUsd);
        if (missing) day.hasMissingCost = true;

        day.items.push({
          botId: row.botId,
          model: row.model,
          turns: row.turns,
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
          cacheReadTokens: row.cacheReadTokens,
          cacheWriteTokens: row.cacheWriteTokens,
          cacheTokens,
          costUsd: row.costUsd,
          missingCost: missing,
        });

        // Model
        let m = modelMap.get(row.model);
        if (m === undefined) {
          m = {
            key: row.model,
            turns: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            cacheTokens: 0,
            costUsd: 0,
            missingCost: false,
          };
          modelMap.set(row.model, m);
        }
        m.turns += row.turns;
        m.inputTokens += row.inputTokens;
        m.outputTokens += row.outputTokens;
        m.cacheReadTokens += row.cacheReadTokens;
        m.cacheWriteTokens += row.cacheWriteTokens;
        m.cacheTokens += cacheTokens;
        m.costUsd = roundCost(m.costUsd + row.costUsd);
        if (missing) m.missingCost = true;

        // Bot
        let b = botMap.get(row.botId);
        if (b === undefined) {
          b = {
            key: row.botId,
            turns: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            cacheTokens: 0,
            costUsd: 0,
            missingCost: false,
          };
          botMap.set(row.botId, b);
        }
        b.turns += row.turns;
        b.inputTokens += row.inputTokens;
        b.outputTokens += row.outputTokens;
        b.cacheReadTokens += row.cacheReadTokens;
        b.cacheWriteTokens += row.cacheWriteTokens;
        b.cacheTokens += cacheTokens;
        b.costUsd = roundCost(b.costUsd + row.costUsd);
        if (missing) b.missingCost = true;
      }

      const daily = [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date));
      const byModel = [...modelMap.values()].sort((a, b) => b.costUsd - a.costUsd || b.turns - a.turns);
      const byBot = [...botMap.values()].sort((a, b) => b.costUsd - a.costUsd || b.turns - a.turns);

      const total: UsageTotalAggregate = {
        turns: totalTurns,
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        cacheReadTokens: totalCacheReadTokens,
        cacheWriteTokens: totalCacheWriteTokens,
        cacheTokens: totalCacheReadTokens + totalCacheWriteTokens,
        costUsd: totalCostUsd,
        hasMissingCost: totalHasMissingCost,
      };

      const text = renderUsageReport({
        days,
        fromDate,
        toDate,
        daily,
        total,
        byModel,
        byBot,
      });

      return textToolResult(text, {
        days,
        fromDate,
        toDate,
        daily,
        total,
        byModel,
        byBot,
      });
    },
  });
}
