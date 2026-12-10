import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { noteBodiesDir } from "../paths.js";
import { openDb } from "../store/db.js";
import { MemoriesRepo } from "../store/memories-repo.js";
import { migrate } from "../store/migrations.js";
import { closeQuietly } from "../store/test-helpers.js";
import { createMemoryTools } from "./memory-tool.js";
import { noteBodyChars, readNoteBody, stripNoteBodyMarker, withNoteBodies, writeNoteBody } from "./note-body.js";
import { createReadNoteTool, NOTE_BODY_READ_CHARS } from "./read-note-tool.js";
import { createRecallMemoryTool } from "./recall-memory-tool.js";
import { memoryRefreshState, renderMemorySnapshot } from "./snapshot.js";

const ctx = {} as ExtensionToolContext;
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function setup(): { db: DatabaseSync; dataDir: string; repo: MemoriesRepo } {
  const db = openDb(":memory:");
  migrate(db);
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-note-body-"));
  cleanups.push(() => closeQuietly(db), () => rmSync(dataDir, { recursive: true, force: true }));
  return { db, dataDir, repo: new MemoriesRepo(db) };
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
}

interface MemoryArgs {
  action: "add" | "replace" | "append" | "remove";
  scope: "user" | "bot";
  kind?: "note" | "journal";
  text?: string;
  old_text?: string;
  body?: string;
  old_body?: string;
}

async function memory(db: DatabaseSync, dataDir: string, args: MemoryArgs, now = 1000, botId = "main"): Promise<string> {
  const [tool] = createMemoryTools({ store: db, botId, dataDir, now: () => now });
  if (tool === undefined) throw new Error("missing memory tool");
  return textOf(await tool.execute("t1", args, undefined, undefined, ctx));
}

async function readNote(db: DatabaseSync, dataDir: string, args: { note: string; offset?: number }, botId = "main"): Promise<string> {
  const [tool] = createReadNoteTool({ store: db, botId, dataDir });
  if (tool === undefined) throw new Error("missing read_note tool");
  return textOf(await tool.execute("t1", args, undefined, undefined, ctx));
}

async function recall(db: DatabaseSync, dataDir: string, query: string, botId = "main"): Promise<string> {
  const [tool] = createRecallMemoryTool({ store: db, botId, dataDir });
  if (tool === undefined) throw new Error("missing recall_memory tool");
  return textOf(await tool.execute("t1", { query }, undefined, undefined, ctx));
}

describe("note body store", () => {
  it("writes, reads and counts bodies in the bot's own folder; blank removes", () => {
    const { dataDir } = setup();
    writeNoteBody(dataDir, "main", "n1", "第一段\n第二段 🙂");
    expect(readdirSync(noteBodiesDir(dataDir, "main"))).toEqual(["n1.md"]);
    expect(readNoteBody(dataDir, "main", "n1")).toBe("第一段\n第二段 🙂");
    // Characters people see: the emoji is one.
    expect(noteBodyChars(dataDir, "main")).toEqual(new Map([["n1", 9]]));
    expect(noteBodyChars(dataDir, "other")).toEqual(new Map());
    writeNoteBody(dataDir, "main", "n1", "  \n");
    expect(readNoteBody(dataDir, "main", "n1")).toBeUndefined();
  });

  it("never turns a note id into a path outside the folder", () => {
    const { dataDir } = setup();
    expect(() => writeNoteBody(dataDir, "main", "../escape", "x")).toThrow(/invalid note id/);
    expect(readNoteBody(dataDir, "main", "../escape")).toBeUndefined();
  });

  it("ignores a temp file left by a crash", () => {
    const { dataDir } = setup();
    writeNoteBody(dataDir, "main", "n1", "正文");
    writeFileSync(join(noteBodiesDir(dataDir, "main"), "n2.md.tmp"), "半截");
    expect([...noteBodyChars(dataDir, "main").keys()]).toEqual(["n1"]);
  });

  it("adds the body size to bot notes in the 记忆 list only", () => {
    const { dataDir, repo } = setup();
    const own = repo.create({ scope: "bot", botId: "main", text: "[项目] 官网改版背景" });
    const plain = repo.create({ scope: "bot", botId: "main", text: "[偏好] 回答简短" });
    const shared = repo.create({ scope: "user", text: "[人物] 叫我老陈" });
    writeNoteBody(dataDir, "main", own.id, "很长的背景");
    const rows = withNoteBodies(dataDir, repo.list());
    expect(rows.find((row) => row.id === own.id)?.bodyChars).toBe(5);
    expect(rows.find((row) => row.id === plain.id)).not.toHaveProperty("bodyChars");
    expect(rows.find((row) => row.id === shared.id)).not.toHaveProperty("bodyChars");
  });

  it("strips the marker from a line copied out of the prompt", () => {
    expect(stripNoteBodyMarker("官网改版背景（正文 1200 字）")).toBe("官网改版背景");
    expect(stripNoteBodyMarker("官网改版背景")).toBe("官网改版背景");
  });
});

describe("memory tool with a body", () => {
  it("adds a one-line note with its body, and the prompt shows the line and the size", async () => {
    const { db, dataDir, repo } = setup();
    const result = await memory(db, dataDir, { action: "add", scope: "bot", text: "[项目] 官网改版：背景、分工和时间表", body: "背景……".repeat(500) });
    expect(result).toContain("已记住：[项目] 官网改版：背景、分工和时间表（正文 2000 字）");
    const [note] = repo.listInScope("bot", "main");
    expect(readNoteBody(dataDir, "main", note?.id ?? "")).toBe("背景……".repeat(500));
    const snapshot = renderMemorySnapshot(db, "main", dataDir);
    expect(snapshot).toContain("- 官网改版：背景、分工和时间表（正文 2000 字）");
    expect(snapshot).toContain("用 read_note 读全文");
    expect(snapshot).not.toContain("背景……背景");
    // The body spends none of the note budget.
    expect(repo.usage().botChars["main"]).toBe("[项目] 官网改版：背景、分工和时间表".length);
  });

  it("keeps bodies off shared notes and journals", async () => {
    const { db, dataDir, repo } = setup();
    expect(await memory(db, dataDir, { action: "add", scope: "user", text: "[人物] 主人的家人", body: "很多细节" })).toContain("body 只能挂在本助手的笔记上");
    expect(await memory(db, dataDir, { action: "add", scope: "bot", kind: "journal", text: "做完了", body: "过程" })).toContain("body 只能挂在本助手的笔记上");
    expect(repo.list()).toEqual([]);
  });

  it("replaces only the body when no text is given, and a blank body removes it", async () => {
    const { db, dataDir, repo } = setup();
    await memory(db, dataDir, { action: "add", scope: "bot", text: "[项目] 周报格式", body: "旧格式" }, 1000);
    const [before] = repo.listInScope("bot", "main");
    // Copied straight from the prompt, marker and all.
    expect(await memory(db, dataDir, { action: "replace", scope: "bot", old_text: "周报格式（正文 3 字）", body: "新格式，分三段" }, 2000)).toContain(
      "已更新记忆：[项目] 周报格式（正文 7 字）",
    );
    const [after] = repo.listInScope("bot", "main");
    expect(after?.text).toBe("[项目] 周报格式");
    expect(after?.updatedAt).toBe(2000);
    expect(readNoteBody(dataDir, "main", before?.id ?? "")).toBe("新格式，分三段");

    expect(await memory(db, dataDir, { action: "replace", scope: "bot", old_text: "周报格式", body: "" }, 3000)).toContain("（已删掉正文）");
    expect(readNoteBody(dataDir, "main", before?.id ?? "")).toBeUndefined();
    expect(repo.listInScope("bot", "main")).toHaveLength(1);
  });

  it("removes the body with its note", async () => {
    const { db, dataDir, repo } = setup();
    await memory(db, dataDir, { action: "add", scope: "bot", text: "[项目] 周报格式", body: "格式" });
    await memory(db, dataDir, { action: "remove", scope: "bot", old_text: "周报格式" });
    expect(repo.list()).toEqual([]);
    expect(noteBodyChars(dataDir, "main")).toEqual(new Map());
  });

  it("does not add the same line twice, and points to replace for its body", async () => {
    const { db, dataDir, repo } = setup();
    await memory(db, dataDir, { action: "add", scope: "bot", text: "[项目] 周报格式" });
    expect(await memory(db, dataDir, { action: "add", scope: "bot", text: "[项目] 周报格式", body: "格式" })).toContain("要换它的正文用 replace");
    expect(repo.list()).toHaveLength(1);
    expect(noteBodyChars(dataDir, "main")).toEqual(new Map());
  });

  it("appends to the end of a body, starting one when there is none", async () => {
    const { db, dataDir, repo } = setup();
    await memory(db, dataDir, { action: "add", scope: "bot", text: "[项目] 调研记录" }, 1000);
    const [note] = repo.listInScope("bot", "main");
    expect(await memory(db, dataDir, { action: "append", scope: "bot", old_text: "调研记录", body: "第一轮：三家" }, 2000)).toContain(
      "已在正文末尾加上 6 字：[项目] 调研记录（正文 6 字）",
    );
    await memory(db, dataDir, { action: "append", scope: "bot", old_text: "调研记录（正文 6 字）", body: "第二轮：两家" }, 3000);
    expect(readNoteBody(dataDir, "main", note?.id ?? "")).toBe("第一轮：三家\n第二轮：两家");
    // The line is untouched, but its new updated_at tells other sessions the body grew.
    expect(repo.listInScope("bot", "main")[0]).toMatchObject({ text: "[项目] 调研记录", updatedAt: 3000 });
    expect(await memory(db, dataDir, { action: "append", scope: "bot", old_text: "调研记录", body: "  " })).toContain("append 需要");
    expect(await memory(db, dataDir, { action: "append", scope: "user", old_text: "调研记录", body: "x" })).toContain("body 只能挂在本助手的笔记上");
  });

  it("changes one passage of a body with old_body, and only a passage that appears once", async () => {
    const { db, dataDir, repo } = setup();
    await memory(db, dataDir, { action: "add", scope: "bot", text: "[项目] 周报格式", body: "开头\n第二段：周一发\n结尾：周一发" });
    const [note] = repo.listInScope("bot", "main");
    const body = (): string | undefined => readNoteBody(dataDir, "main", note?.id ?? "");
    expect(await memory(db, dataDir, { action: "replace", scope: "bot", old_text: "周报格式", old_body: "周一发", body: "周五发" })).toContain(
      "正文里有 2 处这段 old_body",
    );
    expect(await memory(db, dataDir, { action: "replace", scope: "bot", old_text: "周报格式", old_body: "周二发", body: "周五发" })).toContain(
      "正文里没有这段 old_body",
    );
    expect(body()).toBe("开头\n第二段：周一发\n结尾：周一发");
    expect(await memory(db, dataDir, { action: "replace", scope: "bot", old_text: "周报格式", old_body: "第二段：周一发", body: "第二段：周五发" })).toContain(
      "已更新记忆：[项目] 周报格式",
    );
    expect(body()).toBe("开头\n第二段：周五发\n结尾：周一发");
    // An empty body deletes just that passage.
    await memory(db, dataDir, { action: "replace", scope: "bot", old_text: "周报格式", old_body: "\n结尾：周一发", body: "" });
    expect(body()).toBe("开头\n第二段：周五发");
    expect(await memory(db, dataDir, { action: "replace", scope: "bot", old_text: "周报格式", old_body: "开头" })).toContain("old_body 只配 replace 用");
  });

  it("tells the running session when a body's size changes", async () => {
    const { db, dataDir } = setup();
    await memory(db, dataDir, { action: "add", scope: "bot", text: "[项目] 周报格式", body: "格式" }, 1000);
    const before = memoryRefreshState(db, "main", dataDir);
    await memory(db, dataDir, { action: "replace", scope: "bot", old_text: "周报格式", body: "更长的格式" }, 2000);
    const after = memoryRefreshState(db, "main", dataDir);
    expect(after.revision).not.toBe(before.revision);
    expect(after.entries.map((entry) => entry.line)).toEqual(["关于本助手·项目：周报格式（正文 5 字）"]);
  });
});

describe("read_note", () => {
  it("reads a body by the note's line, and says when there is none", async () => {
    const { db, dataDir } = setup();
    await memory(db, dataDir, { action: "add", scope: "bot", text: "[项目] 官网改版背景", body: "第一步：…\n第二步：…" });
    await memory(db, dataDir, { action: "add", scope: "bot", text: "[偏好] 回答简短" });
    const read = await readNote(db, dataDir, { note: "- 官网改版背景（正文 11 字）" });
    expect(read).toContain("<memory-context>");
    expect(read).toContain("笔记：[项目] 官网改版背景");
    expect(read).toContain("正文（11 字）：\n第一步：…\n第二步：…");
    expect(await readNote(db, dataDir, { note: "回答简短" })).toContain("这条笔记没有正文");
    expect(await readNote(db, dataDir, { note: "不存在" })).toContain("没有这一条");
  });

  it("reads a long body in pieces", async () => {
    const { db, dataDir } = setup();
    const body = "字".repeat(NOTE_BODY_READ_CHARS + 500);
    await memory(db, dataDir, { action: "add", scope: "bot", text: "[项目] 长清单", body });
    const first = await readNote(db, dataDir, { note: "长清单" });
    expect(first).toContain(`正文第 1–${String(NOTE_BODY_READ_CHARS)} 字，共 ${String(body.length)} 字，接着读用 offset=${String(NOTE_BODY_READ_CHARS)}：`);
    const rest = await readNote(db, dataDir, { note: "长清单", offset: NOTE_BODY_READ_CHARS });
    expect(rest).toContain(`正文第 ${String(NOTE_BODY_READ_CHARS + 1)}–${String(body.length)} 字，共 ${String(body.length)} 字：\n${"字".repeat(500)}\n`);
  });

  it("picks the note with a body when a short title matches more than one", async () => {
    const { db, dataDir } = setup();
    await memory(db, dataDir, { action: "add", scope: "bot", text: "[约定] 周报周五发" });
    await memory(db, dataDir, { action: "add", scope: "bot", text: "[项目] 周报格式", body: "格式" });
    expect(await readNote(db, dataDir, { note: "周报" })).toContain("笔记：[项目] 周报格式");
    await memory(db, dataDir, { action: "add", scope: "bot", text: "[项目] 周报模板", body: "模板" });
    expect(await readNote(db, dataDir, { note: "周报" })).toContain("有 2 条笔记包含这段文字");
  });

  it("only ever reads this bot's own notes", async () => {
    const { db, dataDir } = setup();
    await memory(db, dataDir, { action: "add", scope: "bot", text: "[项目] 机密项目", body: "细节" }, 1000, "other");
    expect(await readNote(db, dataDir, { note: "机密项目" })).toContain("没有这一条");
    expect(renderMemorySnapshot(db, "main", dataDir)).toBe("");
    expect(await readNote(db, dataDir, { note: "机密项目" }, "other")).toContain("细节");
  });
});

describe("recall_memory over bodies", () => {
  it("finds a word that is only in a body, with a piece around it and where read_note picks up", async () => {
    const { db, dataDir } = setup();
    const body = `${"前情".repeat(40)}供应商报价：甲家 12 万，乙家 9 万。${"后话".repeat(40)}`;
    await memory(db, dataDir, { action: "add", scope: "bot", text: "[项目] 官网改版背景", body });
    await memory(db, dataDir, { action: "add", scope: "bot", text: "[偏好] 回答简短" });
    const found = await recall(db, dataDir, "报价");
    expect(found).toContain("1. [");
    expect(found).toContain("[项目] 官网改版背景（正文 ");
    expect(found).toContain("供应商报价：甲家 12 万");
    expect(found).not.toContain("回答简短");
    const offset = Number(/offset=(\d+)/.exec(found)?.[1]);
    // 报 is character 83; the piece, and read_note from its offset, start 30 before it.
    expect(offset).toBe(83 - 30);
    const read = await readNote(db, dataDir, { note: "官网改版背景", offset });
    expect(read).toContain(`正文第 ${String(offset + 1)}–`);
    expect(read).toContain(`情${"前情".repeat(13)}供应商报价`);
  });

  it("keeps a hit on the line ranked, and marks that the note has a body", async () => {
    const { db, dataDir } = setup();
    await memory(db, dataDir, { action: "add", scope: "bot", text: "[项目] 周报格式", body: "分三段" });
    const found = await recall(db, dataDir, "周报");
    expect(found).toContain("[项目] 周报格式（正文 3 字）");
    expect(found).not.toContain("正文：");
  });

  it("never searches another bot's bodies", async () => {
    const { db, dataDir } = setup();
    await memory(db, dataDir, { action: "add", scope: "bot", text: "[项目] 别人的项目", body: "暗号是蓝鲸" }, 1000, "other");
    expect(await recall(db, dataDir, "蓝鲸")).toContain("没有找到匹配的记忆");
    expect(await recall(db, dataDir, "蓝鲸", "other")).toContain("暗号是蓝鲸");
  });
});
