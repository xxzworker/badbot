import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { OWNER_USER_ID } from "./constants.js";
import { openDb } from "./db.js";
import { migrate } from "./migrations.js";
import { OwnerRepo } from "./owner-repo.js";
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

function createOwner(repo: OwnerRepo) {
  return repo.create({
    passwordHash: "scrypt$1",
    displayName: "老陈",
    avatar: "🙂",
    preferencesJson: '{"theme":"dark"}',
    createdAt: 1000,
  });
}

describe("OwnerRepo", () => {
  it("creates and reads the owner under the fixed user id", () => {
    const repo = new OwnerRepo(freshDb());
    const owner = createOwner(repo);
    expect(owner).toEqual({
      userId: OWNER_USER_ID,
      passwordHash: "scrypt$1",
      displayName: "老陈",
      avatar: "🙂",
      preferencesJson: '{"theme":"dark"}',
      createdAt: 1000,
      totpSecret: null,
      totpLastUsedStep: null,
    });
    expect(repo.get()).toEqual(owner);
  });

  it("returns undefined when no owner exists", () => {
    expect(new OwnerRepo(freshDb()).get()).toBeUndefined();
  });

  it("refuses a second owner row", () => {
    const repo = new OwnerRepo(freshDb());
    createOwner(repo);
    expect(() => createOwner(repo)).toThrow(/already exists/);
  });

  it("updates profile fields and password hash independently", () => {
    const repo = new OwnerRepo(freshDb());
    createOwner(repo);
    const updated = repo.updateProfile({
      displayName: "陈",
      avatar: null,
      preferencesJson: "{}",
    });
    expect(updated?.displayName).toBe("陈");
    expect(updated?.avatar).toBeNull();
    expect(updated?.passwordHash).toBe("scrypt$1");
    expect(repo.setPasswordHash("scrypt$2")).toBe(true);
    expect(repo.get()?.passwordHash).toBe("scrypt$2");
  });

  it("only advances the TOTP replay step", () => {
    const repo = new OwnerRepo(freshDb());
    createOwner(repo);
    expect(repo.setTotpLastUsedStep(10)).toBe(true);
    expect(repo.setTotpLastUsedStep(10)).toBe(false);
    expect(repo.setTotpLastUsedStep(9)).toBe(false);
    expect(repo.get()?.totpLastUsedStep).toBe(10);
  });
});
