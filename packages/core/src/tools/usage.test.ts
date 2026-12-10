import type { DatabaseSync } from "node:sqlite";
import type { UsageRow } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../store/db.js";
import { migrate } from "../store/migrations.js";
import { UsageRepo } from "../store/usage-repo.js";
import { closeQuietly } from "../store/test-helpers.js";
import { createUsageTool, USAGE_TOOL_NAME } from "./usage.js";

const openDbs: DatabaseSync[] = [];

function freshDb(): DatabaseSync {
  const db = openDb(":memory:");
  migrate(db);
  openDbs.push(db);
  return db;
}

afterEach(() => {
  for (const db of openDbs.splice(0).reverse()) {
    closeQuietly(db);
  }
});

const FIXED_NOW = Date.UTC(2026, 10, 15, 12, 0, 0); // 2026-11-15T12:00:00Z

function mockUsage(rows: UsageRow[] = []) {
  const calls: string[] = [];
  return {
    calls,
    repo: {
      listSince(fromDate: string): UsageRow[] {
        calls.push(fromDate);
        return rows.filter((r) => r.date >= fromDate);
      },
    },
  };
}

function run(tool: ReturnType<typeof createUsageTool>, args: Record<string, unknown> = {}) {
  return tool.execute("call-1", args, undefined, undefined, {} as never);
}

describe("usage tool", () => {
  it("counts today once in the requested calendar-day range", async () => {
    const row = { botId: "main", model: "fake", turns: 1, images: 0, inputTokens: 0, outputTokens: 0,
      cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 1 };
    const { repo } = mockUsage([
      { ...row, date: "2026-11-14" },
      { ...row, date: "2026-11-15" },
    ]);
    const tool = createUsageTool({ usage: repo, now: () => FIXED_NOW });
    const result = await run(tool, { days: 1 });
    expect(result.details).toMatchObject({ fromDate: "2026-11-15", toDate: "2026-11-15", total: { turns: 1, costUsd: 1 } });
  });

  it("has correct tool metadata", () => {
    const { repo } = mockUsage();
    const tool = createUsageTool({ usage: repo });
    expect(tool.name).toBe(USAGE_TOOL_NAME);
    expect(tool.label).toBe("用量统计");
    expect(tool.description).toContain("用量与费用统计");
  });

  it("requires either usage repo or store database", () => {
    expect(() => createUsageTool({})).toThrow(/requires either usage repo or store database/);
  });

  it("validates days parameter", async () => {
    const { repo } = mockUsage();
    const tool = createUsageTool({ usage: repo });

    await expect(run(tool, { days: 0 })).rejects.toThrow("天数需在 1 到 90 之间");
    await expect(run(tool, { days: 91 })).rejects.toThrow("天数需在 1 到 90 之间");
    await expect(run(tool, { days: -5 })).rejects.toThrow("天数需在 1 到 90 之间");
    await expect(run(tool, { days: 30.5 as unknown as number })).rejects.toThrow("天数需在 1 到 90 之间");
  });

  it("defaults to 30 days and returns empty report when no rows exist", async () => {
    const { repo, calls } = mockUsage([]);
    const tool = createUsageTool({ usage: repo, now: () => FIXED_NOW });

    const result = await run(tool, {});
    // Inclusive of today: 30 calendar days start on 2026-10-17.
    expect(calls).toEqual(["2026-10-17"]);

    expect(result.content[0]?.type).toBe("text");
    const text = (result.content[0] as { type: "text"; text: string }).text;
    expect(text).toContain("查询周期：近 30 天（2026-10-17 至 2026-11-15）");
    expect(text).toContain("暂无用量记录。");

    const details = result.details as Record<string, unknown>;
    expect(details.days).toBe(30);
    expect(details.fromDate).toBe("2026-10-17");
    expect(details.toDate).toBe("2026-11-15");
    expect(details.daily).toEqual([]);
    expect(details.total).toEqual({
      turns: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheTokens: 0,
      costUsd: 0,
      hasMissingCost: false,
    });
  });

  it("handles custom days (e.g. 7 days)", async () => {
    const { repo, calls } = mockUsage([]);
    const tool = createUsageTool({ usage: repo, now: () => FIXED_NOW });

    const result = await run(tool, { days: 7 });
    // Inclusive of today: seven calendar days start on 2026-11-09.
    expect(calls).toEqual(["2026-11-09"]);
    const text = (result.content[0] as { type: "text"; text: string }).text;
    expect(text).toContain("查询周期：近 7 天（2026-11-09 至 2026-11-15）");
  });

  it("aggregates single day with a single item", async () => {
    const rows: UsageRow[] = [
      {
        date: "2026-11-14",
        botId: "main",
        model: "deepseek/deepseek-chat",
        turns: 3,
        images: 0,
        inputTokens: 3000,
        outputTokens: 500,
        cacheReadTokens: 1000,
        cacheWriteTokens: 200,
        costUsd: 0.005,
      },
    ];
    const { repo } = mockUsage(rows);
    const tool = createUsageTool({ usage: repo, now: () => FIXED_NOW });

    const result = await run(tool, { days: 30 });
    const text = (result.content[0] as { type: "text"; text: string }).text;

    expect(text).toContain("【按天汇总】");
    expect(text).toContain(
      "- 2026-11-14：3 轮 | 输入 3,000 | 输出 500 | 缓存 1,200（读取 1,000，写入 200）| 费用 $0.0050（助手：main，模型：deepseek/deepseek-chat）",
    );
    expect(text).toContain("【总计】");
    expect(text).toContain("轮次总计：3 轮");
    expect(text).toContain("输入 Token 总计：3,000");
    expect(text).toContain("输出 Token 总计：500");
    expect(text).toContain("缓存 Token 总计：1,200（读取 1,000，写入 200）");
    expect(text).toContain("费用总计：$0.0050（数据直接来自报表记录）");
    expect(text).toContain("【花费分布·按模型】");
    expect(text).toContain("- deepseek/deepseek-chat：3 轮 | 输入 3,000 | 输出 500 | 缓存 1,200（读取 1,000，写入 200）| 费用 $0.0050");
    expect(text).toContain("【花费分布·按助手】");
    expect(text).toContain("- main：3 轮 | 输入 3,000 | 输出 500 | 缓存 1,200（读取 1,000，写入 200）| 费用 $0.0050");
  });

  it("aggregates multiple items on the same day and across days", async () => {
    const rows: UsageRow[] = [
      {
        date: "2026-11-13",
        botId: "main",
        model: "deepseek/deepseek-chat",
        turns: 2,
        images: 0,
        inputTokens: 2000,
        outputTokens: 400,
        cacheReadTokens: 500,
        cacheWriteTokens: 0,
        costUsd: 0.003,
      },
      {
        date: "2026-11-13",
        botId: "reviewer",
        model: "anthropic/claude-3-5-sonnet",
        turns: 1,
        images: 0,
        inputTokens: 1000,
        outputTokens: 300,
        cacheReadTokens: 200,
        cacheWriteTokens: 100,
        costUsd: 0.015,
      },
      {
        date: "2026-11-14",
        botId: "main",
        model: "deepseek/deepseek-chat",
        turns: 5,
        images: 0,
        inputTokens: 5000,
        outputTokens: 1000,
        cacheReadTokens: 1500,
        cacheWriteTokens: 0,
        costUsd: 0.007,
      },
    ];
    const { repo } = mockUsage(rows);
    const tool = createUsageTool({ usage: repo, now: () => FIXED_NOW });

    const result = await run(tool, { days: 30 });
    const text = (result.content[0] as { type: "text"; text: string }).text;

    // Day 2026-11-13 has 2 items
    expect(text).toContain("- 2026-11-13：3 轮 | 输入 3,000 | 输出 700 | 缓存 800（读取 700，写入 100）| 费用 $0.0180");
    expect(text).toContain("  · [main] deepseek/deepseek-chat：2 轮 | 输入 2,000 | 输出 400 | 缓存 500（读取 500，写入 0）| 费用 $0.0030");
    expect(text).toContain("  · [reviewer] anthropic/claude-3-5-sonnet：1 轮 | 输入 1,000 | 输出 300 | 缓存 300（读取 200，写入 100）| 费用 $0.0150");

    // Totals
    expect(text).toContain("轮次总计：8 轮");
    expect(text).toContain("输入 Token 总计：8,000");
    expect(text).toContain("输出 Token 总计：1,700");
    expect(text).toContain("缓存 Token 总计：2,300（读取 2,200，写入 100）");
    expect(text).toContain("费用总计：$0.0250（数据直接来自报表记录）");

    // Breakdown sorted by costUsd DESC
    const details = result.details as { byModel: Array<{ key: string; costUsd: number }> };
    expect(details.byModel[0]?.key).toBe("anthropic/claude-3-5-sonnet");
    expect(details.byModel[1]?.key).toBe("deepseek/deepseek-chat");
  });

  it("clearly reports missing price data without hallucination or estimation", async () => {
    const rows: UsageRow[] = [
      {
        date: "2026-11-12",
        botId: "main",
        model: "custom/local-llama",
        turns: 4,
        images: 0,
        inputTokens: 8000,
        outputTokens: 1200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0, // No price data for custom model
      },
      {
        date: "2026-11-13",
        botId: "main",
        model: "openai/gpt-4o",
        turns: 2,
        images: 0,
        inputTokens: 2000,
        outputTokens: 500,
        cacheReadTokens: 400,
        cacheWriteTokens: 0,
        costUsd: 0.02,
      },
    ];
    const { repo } = mockUsage(rows);
    const tool = createUsageTool({ usage: repo, now: () => FIXED_NOW });

    const result = await run(tool, { days: 30 });
    const text = (result.content[0] as { type: "text"; text: string }).text;

    // Daily notes missing price
    expect(text).toContain("2026-11-12");
    expect(text).toContain("费用 $0.0000（缺价格数据）");

    // Total warns about missing cost without inventing a price
    expect(text).toContain("费用总计：$0.0200（注：部分调用缺少价格数据，报表记为 $0.0000，未做估算）");

    // By model shows missing cost
    expect(text).toContain("- custom/local-llama：4 轮 | 输入 8,000 | 输出 1,200 | 缓存 0（读取 0，写入 0）| 费用 $0.0000（缺价格数据）");
  });

  it("handles when all calls lack price data", async () => {
    const rows: UsageRow[] = [
      {
        date: "2026-11-12",
        botId: "main",
        model: "custom/local-llama",
        turns: 1,
        images: 0,
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
      },
    ];
    const { repo } = mockUsage(rows);
    const tool = createUsageTool({ usage: repo, now: () => FIXED_NOW });

    const result = await run(tool, { days: 30 });
    const text = (result.content[0] as { type: "text"; text: string }).text;

    expect(text).toContain("费用总计：$0.0000（注：调用均缺少价格数据，报表记为 $0.0000，未做估算）");
  });

  it("works with sqlite db fallback via deps.store", async () => {
    const db = freshDb();
    const repo = new UsageRepo(db);
    repo.add({
      date: "2026-11-10",
      botId: "main",
      model: "deepseek/deepseek-chat",
      turns: 2,
      inputTokens: 1500,
      outputTokens: 300,
      cacheReadTokens: 400,
      costUsd: 0.0025,
    });

    const tool = createUsageTool({ store: db, now: () => FIXED_NOW });
    const result = await run(tool, { days: 30 });
    const text = (result.content[0] as { type: "text"; text: string }).text;

    expect(text).toContain("2026-11-10");
    expect(text).toContain("轮次总计：2 轮");
    expect(text).toContain("输入 Token 总计：1,500");
    expect(text).toContain("费用总计：$0.0025");
  });
});

