import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** A question one bot sent to another that has not been answered yet. */
export interface StoredAsk {
  id: string;
  askerBotId: string;
  targetBotId: string;
  question: string;
  /** 1 = the first ask of this chain; a reply carries the same hop back. */
  hop: number;
  createdAt: number;
  /** The group the question was asked from; the answer goes back there. */
  roomId?: string;
}

function isStoredAsk(value: unknown): value is StoredAsk {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record["id"] === "string" &&
    typeof record["askerBotId"] === "string" &&
    typeof record["targetBotId"] === "string" &&
    typeof record["question"] === "string" &&
    typeof record["hop"] === "number" &&
    typeof record["createdAt"] === "number" &&
    (record["roomId"] === undefined || typeof record["roomId"] === "string")
  );
}

export function asksPath(dataDir: string): string {
  return join(dataDir, "asks.json");
}

/** Pending asks survive a restart so the asker can be told what happened. */
export class AskStore {
  constructor(private readonly file: string) {}

  load(): StoredAsk[] {
    if (!existsSync(this.file)) return [];
    try {
      const raw: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [];
      const asks = (raw as Record<string, unknown>)["asks"];
      return Array.isArray(asks) ? asks.filter(isStoredAsk) : [];
    } catch {
      return [];
    }
  }

  save(asks: readonly StoredAsk[]): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ version: 1, asks }, null, 2)}\n`);
    renameSync(temp, this.file);
  }
}
