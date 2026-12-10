import { join } from "node:path";

/**
 * On-disk layout owned by pibot core. Kept in one place so the session pool,
 * the history reader and the server agree on where a bot's JSONL lives.
 *
 *   ${dataDir}/sessions/<botId>.jsonl   pi SessionManager file (append-only tree)
 *   ${dataDir}/agent/                   pi agent dir (auth.json, models.json, settings.json)
 */

/** Bot ids end up in a file name, so keep them to a conservative alphabet. */
const BOT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function assertValidBotId(botId: string): string {
  if (!BOT_ID_PATTERN.test(botId)) {
    throw new Error(`Invalid bot id: ${JSON.stringify(botId)}`);
  }
  return botId;
}

export function sessionsDir(dataDir: string): string {
  return join(dataDir, "sessions");
}

/** Per-bot state kept next to its sessions (skill selection, ...). */
export function botStateDir(dataDir: string, botId: string): string {
  return join(dataDir, "bots", assertValidBotId(botId));
}

/** Bodies of a bot's own long notes, one `<noteId>.md` each (memory/note-body.ts). */
export function noteBodiesDir(dataDir: string, botId: string): string {
  return join(botStateDir(dataDir, botId), "notes");
}

export function sessionFilePath(dataDir: string, botId: string): string {
  return join(sessionsDir(dataDir), `${assertValidBotId(botId)}.jsonl`);
}

/** Job ids end up in a file name (UUID from JobRuntime, or a copied resume id). */
const SUBAGENT_JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

/** Background-helper transcripts. Not under sessions/, so history/indexer never see them. */
export function subagentSessionsDir(dataDir: string, botId: string): string {
  return join(dataDir, "subagents", assertValidBotId(botId));
}

export function subagentSessionFile(dataDir: string, botId: string, jobId: string): string {
  if (!SUBAGENT_JOB_ID_PATTERN.test(jobId)) {
    throw new Error("找不到该子任务");
  }
  return join(subagentSessionsDir(dataDir, botId), `${jobId}.jsonl`);
}

export function agentDir(dataDir: string): string {
  return join(dataDir, "agent");
}

export function archiveDir(dataDir: string): string {
  return join(dataDir, "archive");
}

export function mediaDir(dataDir: string): string {
  return join(dataDir, "media");
}

export function databasePath(dataDir: string): string {
  return join(dataDir, "pibot.db");
}

export function secretsPath(dataDir: string): string {
  return join(dataDir, "secrets.json");
}
