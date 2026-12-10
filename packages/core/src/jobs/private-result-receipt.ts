import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseSessionEntries } from "@earendil-works/pi-coding-agent";
import { jobResultIdsOf } from "../message-identity.js";
import { archiveDir, sessionFilePath } from "../paths.js";

/** A completed model step (including tools/NO_REPLY/empty), or text emitted before interruption. */
export function consumesJobResult(message: unknown): boolean {
  if (typeof message !== "object" || message === null || !("role" in message) || message.role !== "assistant" || !("stopReason" in message)) return false;
  if (message.stopReason === "stop" || message.stopReason === "toolUse" || message.stopReason === "length") return true;
  if (message.stopReason !== "error" && message.stopReason !== "aborted") return false;
  return "content" in message && Array.isArray(message.content) && message.content.some((block: unknown) =>
    typeof block === "object" && block !== null && "type" in block && block.type === "text" &&
    "text" in block && typeof block.text === "string" && block.text.trim() !== "",
  );
}

export function isJobResultReceipt(message: unknown, jobId: string): boolean {
  if (!jobResultIdsOf(message).includes(jobId)) return false;
  return consumesJobResult(message);
}

export function hasResultReceiptInFile(file: string, jobId: string): boolean {
  let content: string;
  try {
    content = readFileSync(file, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
  // All persisted branches count: context edits/compaction cannot undo an answer or side effect.
  // pi's parser skips a torn tail without changing the transcript.
  return parseSessionEntries(content).some((entry) =>
    typeof entry === "object" && entry !== null && entry.type === "message" && isJobResultReceipt(entry.message, jobId),
  );
}

/** Reconcile SQLite with pi's independent durable transcript, including a reset chat. */
export function hasPrivateResultReceipt(dataDir: string, botId: string, jobId: string): boolean {
  if (hasResultReceiptInFile(sessionFilePath(dataDir, botId), jobId)) return true;
  let names: string[];
  try {
    names = readdirSync(archiveDir(dataDir));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
  for (const name of names) {
    const suffix = name.slice(botId.length + 1);
    if (name.startsWith(`${botId}-`) && /^\d+\.jsonl$/.test(suffix) && hasResultReceiptInFile(join(archiveDir(dataDir), name), jobId)) return true;
  }
  return false;
}
