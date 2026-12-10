import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MemoryView } from "@pibot/protocol";
import { noteBodiesDir } from "../paths.js";
import { memoryChars } from "../store/memories-repo.js";

/**
 * A bot's own note may carry a body of any length. The note stays one line in the prompt, its entry
 * in an index; the body waits in `bots/<botId>/notes/<noteId>.md` until read_note reads it. Only
 * scope "bot" notes have one, so no other bot ever sees it. The note row is the truth: whoever
 * deletes a note deletes its body.
 */

/** Note ids end up in a file name: UUIDs from MemoriesRepo, or test ids. */
const NOTE_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const BODY_SUFFIX = ".md";

function bodyPath(dataDir: string, botId: string, noteId: string): string | undefined {
  return NOTE_ID_PATTERN.test(noteId) ? join(noteBodiesDir(dataDir, botId), `${noteId}${BODY_SUFFIX}`) : undefined;
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

export function readNoteBody(dataDir: string, botId: string, noteId: string): string | undefined {
  const path = bodyPath(dataDir, botId, noteId);
  if (path === undefined) return undefined;
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

/** Blank removes the body. Written aside and renamed, so a crash never leaves half a body. */
export function writeNoteBody(dataDir: string, botId: string, noteId: string, body: string): void {
  const path = bodyPath(dataDir, botId, noteId);
  if (path === undefined) throw new Error(`invalid note id: ${noteId}`);
  if (body.trim() === "") {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(noteBodiesDir(dataDir, botId), { recursive: true });
  const temp = `${path}.tmp`;
  writeFileSync(temp, body);
  renameSync(temp, path);
}

/** Ids that are not ours (another scope's, or junk from a request) have no file to remove. */
export function deleteNoteBody(dataDir: string, botId: string, noteId: string): void {
  const path = bodyPath(dataDir, botId, noteId);
  if (path !== undefined) rmSync(path, { force: true });
}

/** Note id -> characters in its body, for every body this bot has. */
export function noteBodyChars(dataDir: string, botId: string): Map<string, number> {
  let names: string[];
  try {
    names = readdirSync(noteBodiesDir(dataDir, botId));
  } catch (error) {
    if (isMissing(error)) return new Map();
    throw error;
  }
  const sizes = new Map<string, number>();
  for (const name of names) {
    if (!name.endsWith(BODY_SUFFIX)) continue;
    const id = name.slice(0, -BODY_SUFFIX.length);
    const body = readNoteBody(dataDir, botId, id);
    if (body !== undefined) sizes.set(id, memoryChars(body));
  }
  return sizes;
}

/** What the prompt appends to a note with a body; tools strip it from a line copied back. */
export function noteBodyMarker(chars: number): string {
  return `（正文 ${String(chars)} 字）`;
}

export function stripNoteBodyMarker(line: string): string {
  return line.replace(/（正文 \d+ 字）\s*$/, "").trim();
}

/** The memory list with each bot note's body size, for the 记忆 page. */
export function withNoteBodies(dataDir: string, rows: readonly MemoryView[]): MemoryView[] {
  const sizes = new Map<string, Map<string, number>>();
  return rows.map((row) => {
    if (row.scope !== "bot" || row.kind !== "note" || row.botId === null) return row;
    let bot = sizes.get(row.botId);
    if (bot === undefined) {
      bot = noteBodyChars(dataDir, row.botId);
      sizes.set(row.botId, bot);
    }
    const chars = bot.get(row.id);
    return chars === undefined ? row : { ...row, bodyChars: chars };
  });
}
