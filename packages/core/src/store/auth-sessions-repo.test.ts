import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { AuthSessionsRepo } from "./auth-sessions-repo.js";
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

describe("AuthSessionsRepo", () => {
  it("stores the token hash and looks it up", () => {
    const repo = new AuthSessionsRepo(freshDb());
    const created = repo.create({
      id: "s1",
      tokenHash: "abc",
      label: "Chrome · macOS",
      expiresAt: 9_000,
      createdAt: 1_000,
      ip: "127.0.0.1",
    });
    expect(created.tokenHash).toBe("abc");
    expect(repo.getByTokenHash("abc")).toEqual(created);
    expect(repo.getByTokenHash("nope")).toBeUndefined();
  });

  it("lists only unexpired sessions and can delete others", () => {
    const repo = new AuthSessionsRepo(freshDb());
    repo.create({ id: "live", tokenHash: "a", label: "A", expiresAt: 5_000, createdAt: 1 });
    repo.create({ id: "old", tokenHash: "b", label: "B", expiresAt: 1_000, createdAt: 1 });
    repo.create({ id: "other", tokenHash: "c", label: "C", expiresAt: 5_000, createdAt: 2 });
    expect(repo.listLive(2_000).map((row) => row.id)).toEqual(["other", "live"]);
    expect(repo.deleteOthers("live")).toBe(2);
    expect(repo.listLive(2_000).map((row) => row.id)).toEqual(["live"]);
  });

  it("touches lastSeen and expiry", () => {
    const repo = new AuthSessionsRepo(freshDb());
    repo.create({ id: "s1", tokenHash: "a", label: "A", expiresAt: 5_000, createdAt: 1 });
    expect(repo.touch("s1", 3_000, 8_000, "10.0.0.1")).toBe(true);
    const row = repo.get("s1");
    expect(row?.lastSeenAt).toBe(3_000);
    expect(row?.expiresAt).toBe(8_000);
    expect(row?.ip).toBe("10.0.0.1");
  });
});
