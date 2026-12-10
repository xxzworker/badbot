import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ApiTokensRepo } from "./api-tokens-repo.js";
import { openDb } from "./db.js";
import { migrate } from "./migrations.js";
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

describe("ApiTokensRepo", () => {
  it("stores only the hash and lists tokens newest first", () => {
    const repo = new ApiTokensRepo(freshDb());
    const first = repo.create({
      id: "t1",
      tokenHash: "h1",
      label: "scripts",
      prefix: "pbt_aaaa…",
      createdAt: 1,
    });
    repo.create({
      id: "t2",
      tokenHash: "h2",
      label: "ci",
      prefix: "pbt_bbbb…",
      createdAt: 2,
    });
    expect(first.lastUsedAt).toBeNull();
    expect(repo.getByTokenHash("h1")?.id).toBe("t1");
    expect(repo.list().map((row) => row.id)).toEqual(["t2", "t1"]);
  });

  it("deletes a token and records last use", () => {
    const repo = new ApiTokensRepo(freshDb());
    repo.create({ id: "t1", tokenHash: "h1", label: "a", prefix: "pbt_a…" });
    expect(repo.touchLastUsed("t1", 50)).toBe(true);
    expect(repo.get("t1")?.lastUsedAt).toBe(50);
    expect(repo.delete("t1")).toBe(true);
    expect(repo.get("t1")).toBeUndefined();
    expect(repo.delete("t1")).toBe(false);
  });
});
