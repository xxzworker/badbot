import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { backupDataDir, commandLinePath, restoreDataDir, runAdmin } from "./admin.js";
import { OwnerRepo, migrate, openDb, databasePath } from "@pibot/core";
import { DEFAULT_PREFERENCES } from "@pibot/protocol";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "pibot-admin-backup-"));
  roots.push(root);
  return root;
}

function write(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

/** A data dir with every entry pibot writes, each holding `tag` so a test can tell old from new. */
function populate(dataDir: string, tag: string): void {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, "pibot.db"));
  db.exec(`CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('${tag}');`);
  db.close();
  write(join(dataDir, "secrets.json"), `{"deepseek":{"apiKey":"${tag}"}}\n`);
  chmodSync(join(dataDir, "secrets.json"), 0o600);
  write(join(dataDir, "asks.json"), `{"tag":"${tag}"}\n`);
  for (const dir of ["sessions", "archive", "media", "ssh", "bots/main", "subagents/main", "agent", "rooms/team"]) {
    write(join(dataDir, dir, `${tag}.txt`), tag);
  }
  // Never in a backup, and a restore must leave them where they are.
  write(join(dataDir, "workspace", "notes.md"), `${tag} workspace`);
  write(join(dataDir, "jobs", "job.log"), `${tag} job`);
  write(join(dataDir, "backups", `pibot-${tag}.tgz`), `${tag} older backup`);
  write(join(dataDir, "browser-profile", "Cookies"), tag);
}

function archiveListing(archive: string): string[] {
  return execFileSync("tar", ["-tzf", archive], { encoding: "utf8" })
    .split("\n")
    .map((line) => line.replace(/^\.\//, "").replace(/\/$/, ""))
    .filter((line) => line !== "" && !line.includes("/"));
}

function backup(dataDir: string, archive: string): void {
  const db = new DatabaseSync(join(dataDir, "pibot.db"));
  try {
    backupDataDir(dataDir, archive, db);
  } finally {
    db.close();
  }
}

describe("admin backup", () => {
  it("makes archives containing credentials owner-readable only, including overwrites", () => {
    const root = tempRoot();
    const dataDir = join(root, "data");
    const archive = join(root, "backup.tgz");
    populate(dataDir, "secret");
    backup(dataDir, archive);
    expect(statSync(archive).mode & 0o777).toBe(0o600);
    chmodSync(archive, 0o644);
    backup(dataDir, archive);
    expect(statSync(archive).mode & 0o777).toBe(0o600);
  });

  it("carries every piece of bot state and leaves out the workspace, logs and older backups", () => {
    const root = tempRoot();
    const dataDir = join(root, "data");
    const archive = join(root, "backup.tgz");
    populate(dataDir, "old");

    backup(dataDir, archive);

    expect(archiveListing(archive).sort()).toEqual(
      ["agent", "archive", "asks.json", "bots", "media", "pibot.db", "rooms", "secrets.json", "sessions", "ssh", "subagents"].sort(),
    );
  });
});

describe("admin restore", () => {
  it("replaces only what a backup carries and keeps the rest of the data dir", () => {
    const root = tempRoot();
    const source = join(root, "source");
    const target = join(root, "target");
    const archive = join(root, "backup.tgz");
    populate(source, "new");
    backup(source, archive);
    populate(target, "old");

    const { setAside } = restoreDataDir(target, archive, true);

    const db = new DatabaseSync(join(target, "pibot.db"));
    expect(db.prepare("SELECT value FROM sample").get()).toEqual({ value: "new" });
    db.close();
    expect(readFileSync(join(target, "bots", "main", "new.txt"), "utf8")).toBe("new");
    expect(existsSync(join(target, "bots", "main", "old.txt"))).toBe(false);
    expect(readFileSync(join(target, "asks.json"), "utf8")).toContain("new");
    expect(statSync(join(target, "secrets.json")).mode & 0o777).toBe(0o600);
    // The workspace, the job logs and the backups (the last way back) are untouched.
    expect(readFileSync(join(target, "workspace", "notes.md"), "utf8")).toBe("old workspace");
    expect(readFileSync(join(target, "jobs", "job.log"), "utf8")).toBe("old job");
    expect(readFileSync(join(target, "backups", "pibot-old.tgz"), "utf8")).toBe("old older backup");
    expect(readFileSync(join(target, "browser-profile", "Cookies"), "utf8")).toBe("old");
    // What was replaced is set aside, not deleted.
    expect(setAside).toBeDefined();
    const kept = setAside ?? "";
    expect(readFileSync(join(kept, "sessions", "old.txt"), "utf8")).toBe("old");
    expect(readFileSync(join(kept, "secrets.json"), "utf8")).toContain("old");
    expect(statSync(kept).mode & 0o777).toBe(0o700);
  });

  it("moves a stale WAL away so it is not replayed into the restored database", () => {
    const root = tempRoot();
    const source = join(root, "source");
    const target = join(root, "target");
    const archive = join(root, "backup.tgz");
    populate(source, "new");
    backup(source, archive);
    populate(target, "old");
    write(join(target, "pibot.db-wal"), "stale wal");
    write(join(target, "pibot.db-shm"), "stale shm");

    const { setAside } = restoreDataDir(target, archive, true);

    expect(existsSync(join(target, "pibot.db-wal"))).toBe(false);
    expect(existsSync(join(target, "pibot.db-shm"))).toBe(false);
    expect(readdirSync(setAside ?? "")).toEqual(expect.arrayContaining(["pibot.db-wal", "pibot.db-shm"]));
  });

  it("still needs --force for a data dir that is not empty, and sets nothing aside into an empty one", () => {
    const root = tempRoot();
    const source = join(root, "source");
    const archive = join(root, "backup.tgz");
    populate(source, "new");
    backup(source, archive);

    const busy = join(root, "busy");
    write(join(busy, "workspace", "notes.md"), "mine");
    expect(() => restoreDataDir(busy, archive, false)).toThrow("数据目录不为空");

    const empty = join(root, "empty");
    expect(restoreDataDir(empty, archive, false)).toEqual({ setAside: undefined });
    expect(readFileSync(join(empty, "sessions", "new.txt"), "utf8")).toBe("new");
  });

  it("restores a backup made before bot state was included", () => {
    const root = tempRoot();
    const staging = join(root, "old-format");
    const archive = join(root, "old.tgz");
    mkdirSync(staging, { recursive: true });
    const db = new DatabaseSync(join(staging, "pibot.db"));
    db.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('legacy');");
    db.close();
    for (const dir of ["sessions", "archive", "media", "ssh"]) write(join(staging, dir, "x.txt"), dir);
    execFileSync("tar", ["-czf", archive, "-C", staging, "pibot.db", "sessions", "archive", "media", "ssh"]);
    const target = join(root, "target");
    populate(target, "old");

    restoreDataDir(target, archive, true);

    const restored = new DatabaseSync(join(target, "pibot.db"));
    expect(restored.prepare("SELECT value FROM sample").get()).toEqual({ value: "legacy" });
    restored.close();
    expect(readFileSync(join(target, "workspace", "notes.md"), "utf8")).toBe("old workspace");
  });

  it("refuses an archive with paths it does not own", () => {
    const root = tempRoot();
    const staging = join(root, "evil");
    const archive = join(root, "evil.tgz");
    write(join(staging, "workspace", "x.sh"), "rm -rf /");
    execFileSync("tar", ["-czf", archive, "-C", staging, "workspace"]);
    expect(() => restoreDataDir(join(root, "target"), archive, true)).toThrow("不允许恢复的路径");
  });
});

describe("commandLinePath", () => {
  it("resolves a relative archive name where `pnpm admin` was typed, not in packages/server", () => {
    expect(commandLinePath("badbot.tgz", { INIT_CWD: "/srv/badbot" })).toBe("/srv/badbot/badbot.tgz");
    expect(commandLinePath("/var/backups/b.tgz", { INIT_CWD: "/srv/badbot" })).toBe("/var/backups/b.tgz");
  });

  it("falls back to the working directory when run with node directly", () => {
    expect(commandLinePath("b.tgz", {})).toBe(join(process.cwd(), "b.tgz"));
  });
});

describe("admin two-step verification", () => {
  it("disables 2FA without changing the owner password", async () => {
    const root = tempRoot();
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    const db = openDb(databasePath(dataDir));
    migrate(db);
    const owner = new OwnerRepo(db);
    owner.create({
      passwordHash: "scrypt$1",
      displayName: "主人",
      preferencesJson: JSON.stringify(DEFAULT_PREFERENCES),
    });
    owner.setTotp("JBSWY3DPEHPK3PXP", 42);
    db.close();
    const previous = process.env["PIBOT_DATA_DIR"];
    process.env["PIBOT_DATA_DIR"] = dataDir;
    try {
      expect(await runAdmin(["disable-2fa"])).toBe(0);
    } finally {
      if (previous === undefined) delete process.env["PIBOT_DATA_DIR"];
      else process.env["PIBOT_DATA_DIR"] = previous;
    }
    const reopened = openDb(databasePath(dataDir));
    expect(new OwnerRepo(reopened).get()).toMatchObject({ passwordHash: "scrypt$1", totpSecret: null, totpLastUsedStep: null });
    reopened.close();
  });
});
