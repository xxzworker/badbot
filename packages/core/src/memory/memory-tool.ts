import type { DatabaseSync } from "node:sqlite";
import { Type } from "typebox";
import { stringEnum } from "../tool-schema.js";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  MEMORY_BOT_MAX_CHARS,
  MEMORY_ENTRY_MAX_CHARS,
  MEMORY_USER_MAX_CHARS,
  type MemoryKind,
  type MemoryScope,
} from "@pibot/protocol";
import {
  MemoriesRepo,
  MemoryWriteError,
  memoryChars,
  type MemoryView,
} from "../store/memories-repo.js";
import { inTransaction } from "../store/db.js";
import { deleteNoteBody, noteBodyMarker, readNoteBody, stripNoteBodyMarker, writeNoteBody } from "./note-body.js";

export interface MemoryToolDeps {
  store: DatabaseSync;
  botId: string;
  /** pibot's data dir: the bot's note bodies live in its own folder there (note-body.ts). */
  dataDir: string;
  now?: () => number;
}

const MEMORY_DESCRIPTION = [
  "长期有效的偏好与事实写进有上限的笔记，「哪天发生了什么」写进按日期归档的日志。",
  `共享笔记${String(MEMORY_USER_MAX_CHARS)}字、本助手${String(MEMORY_BOT_MAX_CHARS)}字、单条${String(MEMORY_ENTRY_MAX_CHARS)}字，日志不计入。`,
  "笔记每轮注入；日志只有最近几条注入，更早的用 recall_memory 查。笔记以短标签开头：[偏好] [人物] [项目] [约定] [其他]。",
  "本助手要长期留着的长内容（项目背景、调研结论、长清单）：text 写一行标题和要点，全文放 body，不限字数、不占预算；提示词里只有那一行，用到时 read_note 读全文。",
  "body 只能挂在 scope=bot 的笔记上；关于主人的事照旧写进共享笔记，写短。replace 只给 body 就整篇换正文，body 给空字符串删掉正文；只改其中一段时加 old_body；往正文末尾加内容用 append。",
  "",
  "什么时候记：学到该进任何一类的事就直接记，不必先问，回复里顺口提一句。",
  "- 用户说「记住」「以后都…」→ 一定记下",
  "- 关于主人的长期事实（称呼、时区、住哪等）→ scope=user",
  "- 用户分派给你的长期职责（以后由你负责什么）→ scope=bot",
  "- 以后每次都要照做的偏好、约定 → kind=note",
  "- 做完的活、定下的事 → kind=journal",
  "一次性信息（这次的任务细节、临时数字、闲聊）哪类都不是，不记。",
  "",
  "不记密钥、密码、验证码；地址、电话、邮箱、卡号、登录信息也不进记忆（密钥走设置页），最多写一句「存在密钥里」。",
  "改错：用 replace 换成对的；不确定原文先 recall_memory 找到再 remove。用户说「忘掉…」也是 remove；按较新的说法做了就把旧的改掉。",
  "冲突：怎么做本助手的活以本助手记忆为准；关于主人的事实以较新的为准，拿不准就问主人。",
  "超预算时先 remove 或 replace 合并旧条目，再 add。",
].join("\n");

function ok(text: string): { content: Array<{ type: "text"; text: string }>; details: Record<string, never> } {
  return { content: [{ type: "text", text }], details: {} };
}

function formatEntries(rows: MemoryView[]): string {
  if (rows.length === 0) return "（当前没有条目）";
  return rows.map((row) => `- ${row.text}`).join("\n");
}

function usageLine(repo: MemoriesRepo, botId: string): string {
  const usage = repo.usage();
  const botChars = usage.botChars[botId] ?? 0;
  return `当前用量：关于用户 ${String(usage.userChars)}/${String(usage.userMax)} 字，本助手 ${String(botChars)}/${String(usage.botMax)} 字。`;
}

/** Above 80% of a scope's cap, nudge the model to consolidate. */
function nearCapLine(scope: MemoryScope, repo: MemoriesRepo, botId: string): string {
  const usage = repo.usage();
  const chars = scope === "user" ? usage.userChars : (usage.botChars[botId] ?? 0);
  const max = scope === "user" ? usage.userMax : usage.botMax;
  if (chars * 5 <= max * 4) return "";
  const percent = Math.round((chars / max) * 100);
  return `${scope === "user" ? "关于用户的记忆" : "本助手记忆"}已用 ${String(percent)}%，请合并重复条目、删除过时内容。`;
}

function writeResult(
  message: string,
  scope: MemoryScope,
  repo: MemoriesRepo,
  botId: string,
): ReturnType<typeof ok> {
  const lines = [message, usageLine(repo, botId)];
  const hint = nearCapLine(scope, repo, botId);
  if (hint !== "") lines.push(hint);
  return ok(lines.join("\n"));
}

function parseScope(value: string): MemoryScope {
  if (value === "user" || value === "bot") return value;
  throw new MemoryWriteError("validation", "scope 只能是 user 或 bot");
}

function parseKind(value: string | undefined): MemoryKind {
  if (value === undefined || value === "note") return "note";
  if (value === "journal") return "journal";
  throw new MemoryWriteError("validation", "kind 只能是 note 或 journal");
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * The entries `old_text` points at. Identical text is the same fact written twice (the same bot
 * twice, or two bots agreeing), so it counts as one target and every copy is replaced or removed.
 * Different texts that merely share the substring stay ambiguous: the model must pick one.
 */
function locateEntries(
  repo: MemoriesRepo,
  scope: MemoryScope,
  botId: string | null,
  oldText: string,
  kind: MemoryKind,
): MemoryView[] {
  try {
    return [repo.findUniqueByOldText(scope, botId, oldText, kind)];
  } catch (error) {
    if (!(error instanceof MemoryWriteError) || error.code !== "ambiguous") throw error;
    const needle = oldText.trim();
    const rows = repo.listInScope(scope, botId).filter((row) => row.kind === kind);
    const exact = rows.filter((row) => row.text === needle);
    const matches = exact.length > 0 ? exact : rows.filter((row) => row.text.includes(needle));
    const first = matches[0];
    if (first === undefined) throw error;
    if (matches.every((row) => row.text === first.text)) return matches;
    throw new MemoryWriteError(
      "ambiguous",
      `有 ${String(matches.length)} 条内容不同的记忆包含这段 old_text，请从现有记忆里复制一条的完整原文再试。`,
    );
  }
}

/** What a write did to the body, after the note line it reports. */
function bodyResult(body: string | undefined): string {
  if (body === undefined) return "";
  return body.trim() === "" ? "（已删掉正文）" : noteBodyMarker(memoryChars(body));
}

/** A body with the one passage `oldBody` swapped for `newBody`, like the edit tool. */
function editBody(current: string, oldBody: string, newBody: string): string {
  if (oldBody === "") throw new MemoryWriteError("validation", "old_body 不能为空，照抄正文里要改的那段。");
  const count = current.split(oldBody).length - 1;
  if (count === 0) throw new MemoryWriteError("not_found", "正文里没有这段 old_body，先用 read_note 读出原文再照抄。");
  if (count > 1) {
    throw new MemoryWriteError("ambiguous", `正文里有 ${String(count)} 处这段 old_body，多抄一点前后文让它唯一。`);
  }
  const at = current.indexOf(oldBody);
  return `${current.slice(0, at)}${newBody}${current.slice(at + oldBody.length)}`;
}

/** `已忘掉：x` / `已忘掉 2 条重复：x` — one fact, one sentence, however many rows it had. */
function duplicateCountText(count: number): string {
  return count > 1 ? ` ${String(count)} 条重复` : "";
}

export function createMemoryTools(deps: MemoryToolDeps): ToolDefinition[] {
  const now = deps.now ?? Date.now;
  const memory = defineTool({
    name: "memory",
    label: "记忆",
    description: MEMORY_DESCRIPTION,
    parameters: Type.Object({
      action: stringEnum(["add", "replace", "append", "remove"], {
        description: "add 新增；replace 用 old_text 定位后整条替换为 text；append 往 old_text 那条笔记的正文末尾加上 body；remove 删除",
      }),
      scope: stringEnum(["user", "bot"], {
        description: "user=关于主人、所有助手共享；bot=仅本助手",
      }),
      kind: Type.Optional(
        stringEnum(["note", "journal"], {
          description: "note=长期事实/偏好（默认）；journal=按日期记录发生的事",
        }),
      ),
      text: Type.Optional(Type.String({ description: "add/replace 的新内容" })),
      body: Type.Optional(Type.String({ description: "正文，只用于 scope=bot 的笔记，不限字数：通常是全文；append 时是加在末尾的部分；有 old_body 时是那段改后的文字" })),
      old_body: Type.Optional(Type.String({ description: "replace 时只改正文里的一段：照抄那段原文，要唯一" })),
      old_text: Type.Optional(Type.String({ description: "replace/append/remove 时用来定位唯一一条记忆的子串；会命中多条时复制那条的完整原文" })),
    }),
    async execute(_toolCallId, params) {
      const repo = new MemoriesRepo(deps.store);
      // Set before the guards run, so the memory_full branch can still list what is in scope.
      let scope: MemoryScope | undefined;
      let botId: string | null = null;
      try {
        // Inside the try on purpose: a caller that bypasses the schema gets a hint to correct
        // itself, not a tool error the model cannot act on.
        scope = parseScope(params.scope);
        botId = scope === "bot" ? deps.botId : null;
        const kind = parseKind(params.kind);
        const text = asOptionalString(params.text);
        const rawOldText = asOptionalString(params.old_text);
        // A line copied from the prompt carries the body marker the stored note does not.
        const oldText = rawOldText === undefined ? undefined : stripNoteBodyMarker(rawOldText);
        const body = asOptionalString(params.body);
        const oldBody = asOptionalString(params.old_body);
        if ((body !== undefined || oldBody !== undefined) && (scope !== "bot" || kind !== "note")) {
          throw new MemoryWriteError("validation", "body 只能挂在本助手的笔记上（scope=bot、kind=note）；关于主人的事写进共享笔记，写短。");
        }
        if (oldBody !== undefined && (params.action !== "replace" || body === undefined)) {
          throw new MemoryWriteError("validation", "old_body 只配 replace 用，body 写成那段改后的文字（删掉那段就给空字符串）。");
        }
        if (params.action === "add") {
          if (text === undefined) {
            throw new MemoryWriteError("validation", "add 需要 text。");
          }
          // Writing the same fact twice only spends the budget twice and makes remove/replace
          // ambiguous later, so an identical note in this scope is not stored again.
          const existing = kind === "note"
            ? repo.listInScope(scope, botId).find((row) => row.kind === "note" && row.text === text.trim())
            : undefined;
          // A blank body on a new note is no body.
          const newBody = body?.trim() === "" ? undefined : body;
          if (existing !== undefined) {
            const hint = newBody === undefined ? "" : "要换它的正文用 replace。";
            return writeResult(`这条已经记过了：${existing.text}${hint}`, scope, repo, deps.botId);
          }
          const created = repo.create({
            scope,
            botId,
            text,
            kind,
            authorBotId: deps.botId,
            createdAt: now(),
          });
          if (newBody !== undefined) {
            try {
              writeNoteBody(deps.dataDir, deps.botId, created.id, newBody);
            } catch (error) {
              repo.delete(created.id);
              throw error;
            }
          }
          return writeResult(
            `已记住：${created.text}${bodyResult(newBody)}`,
            scope,
            repo,
            deps.botId,
          );
        }
        if (params.action === "replace") {
          if (oldText === undefined) {
            throw new MemoryWriteError("validation", "replace 需要 old_text，请从现有记忆原文里复制一段唯一的子串。");
          }
          if (text === undefined && body === undefined) {
            throw new MemoryWriteError("validation", "replace 需要 text（或只换正文时给 body）。");
          }
          const found = locateEntries(repo, scope, botId, oldText, kind);
          const target = found[0];
          if (target === undefined) {
            throw new MemoryWriteError("not_found", "没有找到包含这段 old_text 的记忆。");
          }
          // Worked out before anything is written: a passage that does not match changes nothing.
          let nextBody = body;
          if (oldBody !== undefined) {
            const current = readNoteBody(deps.dataDir, deps.botId, target.id);
            if (current === undefined) {
              throw new MemoryWriteError("validation", "这条笔记还没有正文，不用 old_body，把全文写进 body。");
            }
            nextBody = editBody(current, oldBody, body ?? "");
          }
          const updated = inTransaction(deps.store, () => {
            // The removed copies free budget for the replacement. Roll them back too if
            // validation or the write fails, so a failed merge cannot lose a note.
            for (const row of found.slice(1)) repo.delete(row.id);
            // Rewritten even when only the body changes: the new updated_at tells the bot's
            // other sessions their memory changed.
            return repo.update(target.id, text ?? target.text, now(), deps.botId);
          });
          if (scope === "bot") {
            for (const row of found.slice(1)) deleteNoteBody(deps.dataDir, deps.botId, row.id);
            if (nextBody !== undefined) writeNoteBody(deps.dataDir, deps.botId, target.id, nextBody);
          }
          const next = updated ?? target;
          return writeResult(
            `已更新记忆${duplicateCountText(found.length)}：${next.text}${bodyResult(nextBody)}`,
            scope,
            repo,
            deps.botId,
          );
        }
        if (params.action === "append") {
          if (oldText === undefined || body === undefined || body.trim() === "") {
            throw new MemoryWriteError("validation", "append 需要 old_text（定位那条笔记）和要加在正文末尾的 body。");
          }
          const target = locateEntries(repo, scope, botId, oldText, kind)[0];
          if (target === undefined) {
            throw new MemoryWriteError("not_found", "没有找到包含这段 old_text 的记忆。");
          }
          const current = readNoteBody(deps.dataDir, deps.botId, target.id) ?? "";
          const nextBody = current === "" || current.endsWith("\n") ? `${current}${body}` : `${current}\n${body}`;
          writeNoteBody(deps.dataDir, deps.botId, target.id, nextBody);
          // The new updated_at tells the bot's other sessions the note changed.
          repo.update(target.id, target.text, now(), deps.botId);
          return writeResult(
            `已在正文末尾加上 ${String(memoryChars(body))} 字：${target.text}${bodyResult(nextBody)}`,
            scope,
            repo,
            deps.botId,
          );
        }
        if (oldText === undefined) {
          throw new MemoryWriteError("validation", "remove 需要 old_text，请从现有记忆原文里复制一段唯一的子串。");
        }
        const found = locateEntries(repo, scope, botId, oldText, kind);
        for (const row of found) repo.delete(row.id);
        if (scope === "bot") for (const row of found) deleteNoteBody(deps.dataDir, deps.botId, row.id);
        return writeResult(
          `已忘掉${duplicateCountText(found.length)}：${found[0]?.text ?? oldText}`,
          scope,
          repo,
          deps.botId,
        );
      } catch (error) {
        if (error instanceof MemoryWriteError) {
          if (error.code === "memory_full" && scope !== undefined) {
            const existing = repo.listInScope(scope, botId);
            return ok(
              `${error.message}\n现有条目：\n${formatEntries(existing)}\n请先用 action=remove 删除或用 replace 合并，再添加。`,
            );
          }
          return ok(error.message);
        }
        throw error;
      }
    },
  });
  return [memory];
}
