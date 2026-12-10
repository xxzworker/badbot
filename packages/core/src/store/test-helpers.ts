import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { CardsRepo } from "./cards-repo.js";
import { openDb } from "./db.js";
import { migrate } from "./migrations.js";

export interface TempDb {
  path: string;
  cleanup(): void;
}

export function createTempDb(): TempDb {
  const dir = mkdtempSync(join(tmpdir(), "pibot-store-"));
  return {
    path: join(dir, "pibot.db"),
    cleanup(): void {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function closeQuietly(db: DatabaseSync): void {
  if (db.isOpen) {
    db.close();
  }
}

/** A migrated in-memory database's owner-card table, for gate tests. */
export function memoryCardsRepo(): CardsRepo {
  const db = openDb(":memory:");
  migrate(db);
  return new CardsRepo(db);
}
