import { join } from "node:path";

export function roomSessionsDir(dataDir: string, roomId: string): string {
  return join(dataDir, "rooms", roomId);
}

export function roomSessionFilePath(dataDir: string, roomId: string, botId: string): string {
  return join(roomSessionsDir(dataDir, roomId), `${botId}.jsonl`);
}

export function roomArchiveDir(dataDir: string, roomId: string, now: number): string {
  return join(dataDir, "archive", "rooms", `${roomId}-${String(now)}`);
}
