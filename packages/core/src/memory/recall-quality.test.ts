import type { DatabaseSync } from "node:sqlite";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../store/db.js";
import { migrate } from "../store/migrations.js";
import { MemoriesRepo } from "../store/memories-repo.js";
import { SearchIndex } from "../store/search-repo.js";
import { closeQuietly } from "../store/test-helpers.js";
import { createRecallMemoryTool } from "./recall-memory-tool.js";
import { createSearchTools } from "./search-tool.js";

/**
 * Offline recall corpus: how often does a real-looking question put the message
 * that answers it into the Top-K? Chinese first, with the English words, numbers,
 * paths, versions, IPs and ports a self-hosted bot actually sees.
 *
 * The numbers this prints are retained for the internal recall audit.
 */

const ctx = {} as ExtensionToolContext;
const openDbs: DatabaseSync[] = [];
/** No note bodies on disk: reading a missing folder finds none. */
const NO_BODIES = "/nonexistent/pibot-data";
const HOUR = 3_600_000;
const T0 = new Date(2026, 9, 20, 9, 0).getTime();
/** Top-K the model actually gets: session_search defaults to 8 results. */
const TOP_K = 8;

afterEach(() => {
  for (const db of openDbs.splice(0).reverse()) closeQuietly(db);
});

function freshDb(): DatabaseSync {
  const db = openDb(":memory:");
  migrate(db);
  openDbs.push(db);
  return db;
}

/**
 * `session_search` picks the FTS5 table when the SQLite build has it and falls back to
 * LIKE over the pre-tokenised text otherwise. This flips the already-probed flag so the
 * fallback path can be measured on a build that does have FTS5.
 */
function withoutFts5(index: SearchIndex): SearchIndex {
  Object.defineProperty(index, "hasFts5", { value: false });
  return index;
}

interface CorpusRow {
  id: string;
  role: "user" | "assistant";
  text: string;
  at: number;
}

/** Filler so a loose (OR) query has more candidates than one page of results. */
const FILLER = [
  "昨天那个会开得有点久",
  "昨天说的需求我再确认一下",
  "昨天下午的日志我看了",
  "昨天机器重启了一次",
  "昨天说的事情先别动",
  "昨天那个端口的问题还在",
  "昨天说的方案要改",
  "昨天说好的时间改一下",
  "昨天说的东西我忘了",
  "昨天说的那个版本不稳定",
  "昨天的部署日志还在",
  "上午把周报发你了",
  "下午再看一下监控",
  "晚点我回来处理",
];

const CORPUS: readonly CorpusRow[] = [
  { id: "nginx-port", role: "assistant", text: "nginx 配置改好了，监听端口 8080，转发到 3000", at: T0 + HOUR },
  { id: "db-port", role: "user", text: "数据库还是 5432，别改", at: T0 + 2 * HOUR },
  { id: "bump-140", role: "assistant", text: "升级到 v1.4.0 之后语音就不掉了", at: T0 + 3 * HOUR },
  { id: "bump-139", role: "user", text: "v1.3.9 也有这个问题", at: T0 + 4 * HOUR },
  { id: "certs", role: "assistant", text: "证书放在 /etc/nginx/certs 下面", at: T0 + 5 * HOUR },
  { id: "hosts", role: "user", text: "那个配置文件 /etc/hosts 也改过", at: T0 + 6 * HOUR },
  { id: "machine", role: "user", text: "昨天说的那台机器是 192.168.1.10，端口 22", at: T0 + 7 * HOUR },
  { id: "plan-old", role: "user", text: "昨天说的那个方案先放着", at: T0 + 8 * HOUR },
  { id: "meeting-three", role: "user", text: "今天下午三点开会，别忘了", at: T0 + 9 * HOUR },
  { id: "meeting-two", role: "user", text: "下午两点半先对一下需求", at: T0 + 10 * HOUR },
  { id: "deploy", role: "assistant", text: "deployment 脚本在 scripts/deploy.sh", at: T0 + 11 * HOUR },
  { id: "sugar", role: "user", text: "咖啡不加糖，谢谢", at: T0 + 12 * HOUR },
  { id: "emoji", role: "assistant", text: "修好了 🎉🎉 你看一下", at: T0 + 13 * HOUR },
  { id: "kana", role: "user", text: "カタカナ の メモ も ある", at: T0 + 14 * HOUR },
  { id: "cyrillic", role: "user", text: "привет из заметки", at: T0 + 15 * HOUR },
  { id: "fullwidth", role: "user", text: "端口是 ８０９０ 记得", at: T0 + 16 * HOUR },
  ...FILLER.map((text, i) => ({ id: `filler-${String(i)}`, role: "user" as const, text, at: T0 + (17 + i) * HOUR })),
  { id: "newest", role: "assistant", text: "今天先这样，明天再说", at: T0 + 40 * HOUR },
];

interface QualityCase {
  query: string;
  want: string;
  /** Where the expected message must land. Top-K is the product claim; @1 is a ranking claim. */
  at1?: boolean;
  note: string;
}

const CASES: readonly QualityCase[] = [
  { query: "端口 8080", want: "nginx-port", at1: true, note: "port + number" },
  { query: "8080", want: "nginx-port", at1: true, note: "bare port" },
  { query: "v1.4.0", want: "bump-140", at1: true, note: "version" },
  { query: "1.4.0", want: "bump-140", note: "version without the v" },
  { query: "/etc/nginx", want: "certs", at1: true, note: "absolute path" },
  { query: "192.168.1.10", want: "machine", at1: true, note: "IP" },
  { query: "下午三点", want: "meeting-three", at1: true, note: "time, Chinese" },
  { query: "昨天说的那台机器", want: "machine", at1: true, note: "exact Chinese phrase" },
  { query: "昨天说的那台机器怎么登录的", want: "machine", note: "longer question, loosen to OR" },
  { query: "糖", want: "sugar", note: "single Han character" },
  { query: "deploy", want: "deploy", note: "ASCII prefix (deployment)" },
  { query: "🎉", want: "emoji", note: "emoji only" },
  { query: "カタカナ", want: "kana", note: "katakana" },
  { query: "привет", want: "cyrillic", note: "cyrillic" },
  { query: "8090", want: "fullwidth", note: "half-width digits find full-width body" },
  { query: "８０９０", want: "fullwidth", note: "full-width digits" },
  { query: "８０８０", want: "nginx-port", note: "full-width query finds half-width body" },
  { query: "8080 转发", want: "nginx-port", note: "ASCII + Chinese" },
];

interface Score {
  at1: number;
  at5: number;
  at8: number;
  total: number;
}

function rankOf(index: SearchIndex, query: string, want: string): number {
  const hits = index.search(query, { limit: TOP_K });
  const at = hits.findIndex((hit) => hit.messageId === want);
  return at < 0 ? Number.POSITIVE_INFINITY : at + 1;
}

function measure(index: SearchIndex, label: string): Score {
  const score: Score = { at1: 0, at5: 0, at8: 0, total: CASES.length };
  const lines: string[] = [];
  for (const item of CASES) {
    const rank = rankOf(index, item.query, item.want);
    lines.push(`  ${item.query} -> #${String(rank)} (${item.note})`);
    if (rank === 1) score.at1 += 1;
    if (rank <= 5) score.at5 += 1;
    if (rank <= TOP_K) score.at8 += 1;
  }
  console.log(`${label}: hits@1=${String(score.at1)}/${String(score.total)} hits@5=${String(score.at5)}/${String(score.total)} hits@8=${String(score.at8)}/${String(score.total)}\n${lines.join("\n")}`);
  return score;
}

function indexCorpus(index: SearchIndex): void {
  CORPUS.forEach((row) => {
    index.upsert({ botId: "main", messageId: row.id, role: row.role, text: row.text, createdAt: row.at });
  });
}

describe("session_search recall corpus", () => {
  it("finds every expected message in the Top-K with FTS5", () => {
    const index = new SearchIndex(freshDb());
    expect(index.hasFts5).toBe(true);
    indexCorpus(index);
    const score = measure(index, "fts5");
    expect(score.at8).toBe(score.total);
    const misses = CASES.filter((item) => rankOf(index, item.query, item.want) > 1 && item.at1 === true);
    expect(misses).toEqual([]);
  });

  it("finds the same expected messages when FTS5 is unavailable", () => {
    const index = withoutFts5(new SearchIndex(freshDb()));
    indexCorpus(index);
    const score = measure(index, "like-fallback");
    expect(score.at8).toBe(score.total);
    const misses = CASES.filter((item) => rankOf(index, item.query, item.want) > 1 && item.at1 === true);
    expect(misses).toEqual([]);
  });

  it("keeps archived messages searchable and labelled", async () => {
    const db = freshDb();
    const index = new SearchIndex(db);
    index.upsert({ botId: "main", messageId: "old", role: "user", text: "上个月说的端口 8080", createdAt: T0, archived: true });
    index.upsert({ botId: "main", messageId: "new", role: "assistant", text: "今天的端口还是 8080", createdAt: T0 + HOUR });
    const [tool] = createSearchTools({ store: db, botId: "main" });
    if (tool === undefined) throw new Error("missing session_search");
    const result = await tool.execute("t", { query: "端口 8080" }, undefined, undefined, ctx);
    const text = result.content.map((block) => ("text" in block ? block.text : "")).join("");
    expect(text).toContain("已归档");
    expect(text).toContain("上个月说的端口 8080");
    expect(text).toContain("今天的端口还是 8080");
  });

  it("marks group-chat hits so a private search cannot pass them off as a private message", async () => {
    const db = freshDb();
    const index = new SearchIndex(db);
    index.upsert({ botId: "", roomId: "team", messageId: "r1", role: "user", text: "群里说过端口 8080", createdAt: T0 });
    index.upsert({ botId: "main", messageId: "d1", role: "user", text: "私聊说过端口 8080", createdAt: T0 + HOUR });
    const [tool] = createSearchTools({ store: db, botId: "main" });
    if (tool === undefined) throw new Error("missing session_search");
    const result = await tool.execute("t", { query: "端口 8080" }, undefined, undefined, ctx);
    const text = result.content.map((block) => ("text" in block ? block.text : "")).join("");
    expect(text).toContain("群聊");
  });
});

describe("recall_memory corpus", () => {
  const MEMORIES = [
    "网关监听端口 22，只开了 ssh",
    "网关监听端口 8080，转发到 3000",
    "旧版本 v1.2.0 会掉线",
    "升级到 v1.4.0 就好了",
    "证书在 /etc/hosts 里配过",
    "证书放在 /etc/nginx/certs",
    "昨天说的那台机器是 192.168.1.10",
    "今天的会改到下午两点",
    "今天的会还是在下午三点",
    "发给用户的进度是 🎉",
    "カタカナ の メモ",
    "端口写成全角 ８０９０ 过",  ];

  function seedMemories(db: DatabaseSync): void {
    db.prepare(
      `INSERT INTO bots (id, user_id, name, persona, model, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("main", "owner", "小助手", "", "x", 1, 1);
    const repo = new MemoriesRepo(db);
    for (const text of MEMORIES) {
      repo.create({ botId: "main", kind: "note", scope: "bot", text });
    }
  }

  async function recall(db: DatabaseSync, query: string): Promise<string[]> {
    const [tool] = createRecallMemoryTool({ store: db, botId: "main", dataDir: NO_BODIES });
    if (tool === undefined) throw new Error("missing recall_memory");
    const result = await tool.execute("t", { query }, undefined, undefined, ctx);
    const text = result.content.map((block) => ("text" in block ? block.text : "")).join("");
    return text.split("\n").filter((line) => /^\d+\. \[/.test(line));
  }

  it("puts the answering memory in the Top-K", async () => {
    const db = freshDb();
    seedMemories(db);
    const cases: Array<{ query: string; want: string }> = [
      { query: "端口 8080", want: "8080" },
      { query: "v1.4.0", want: "v1.4.0" },
      { query: "/etc/nginx", want: "/etc/nginx/certs" },
      { query: "昨天说的那台机器", want: "192.168.1.10" },
      { query: "下午三点", want: "下午三点" },
      { query: "🎉", want: "🎉" },
      { query: "カタカナ", want: "カタカナ" },
      { query: "8090", want: "８０９０" },
      { query: "８０９０", want: "８０９０" },
    ];
    let hits = 0;
    const misses: string[] = [];
    for (const item of cases) {
      const rows = await recall(db, item.query);
      const top = rows.slice(0, TOP_K);
      const rank = top.findIndex((line) => line.includes(item.want));
      if (rank >= 0) hits += 1;
      else misses.push(item.query);
      console.log(`  ${item.query} -> ${rank < 0 ? "miss" : `#${String(rank + 1)}`}`);
    }
    console.log(`recall_memory: hits@8=${String(hits)}/${String(cases.length)}`);
    expect(misses).toEqual([]);
  });
});
