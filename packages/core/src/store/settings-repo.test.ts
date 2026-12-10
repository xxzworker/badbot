import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "./db.js";
import { migrate } from "./migrations.js";
import { SettingsRepo } from "./settings-repo.js";
import { closeQuietly } from "./test-helpers.js";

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

describe("SettingsRepo", () => {
  it("round-trips JSON values and overwrites on set", () => {
    const repo = new SettingsRepo(freshDb());
    expect(repo.get("security")).toBeUndefined();
    repo.set("security", { approvalTimeoutSec: 30 });
    expect(repo.get("security")).toEqual({ approvalTimeoutSec: 30 });
    repo.set("security", { approvalTimeoutSec: 60, dangerousCommands: ["rm"] });
    expect(repo.get("security")).toEqual({
      approvalTimeoutSec: 60,
      dangerousCommands: ["rm"],
    });
    expect(repo.delete("security")).toBe(true);
    expect(repo.get("security")).toBeUndefined();
  });
});
