import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { HostsRepo } from "./hosts-repo.js";
import { closeQuietly } from "./test-helpers.js";
import { migrate } from "./migrations.js";
import { openDb } from "./db.js";

const databases: DatabaseSync[] = [];

function repo(userId = "owner"): HostsRepo {
  const db = openDb(":memory:");
  databases.push(db);
  migrate(db);
  return new HostsRepo(db, userId);
}

afterEach(() => {
  for (const db of databases.splice(0).reverse()) closeQuietly(db);
});

describe("HostsRepo", () => {
  it("creates hosts with safe defaults and returns them in id order", () => {
    // Protects first-run SSH host setup from missing port, directory, or status defaults.
    const hosts = repo();
    hosts.create({ id: "z", name: "Z", host: "z.example", user: "alice" });
    hosts.create({ id: "a", name: "A", host: "a.example", user: "bob", port: 2200, dir: "/srv", hasOwnKey: true });
    expect(hosts.list()).toEqual([
      expect.objectContaining({ id: "a", port: 2200, dir: "/srv", hasOwnKey: true, status: "unknown" }),
      expect.objectContaining({ id: "z", port: 22, dir: "~", hasOwnKey: false, status: "unknown" }),
    ]);
  });

  it("updates every mutable field and leaves a no-op patch unchanged", () => {
    // Protects connection-status updates from dropping optional fields during partial writes.
    const hosts = repo();
    hosts.create({ id: "h", name: "Old", host: "old.example", user: "alice" });
    expect(hosts.update("h", {
      name: "New", host: "new.example", port: 2222, user: "bob", dir: "/srv", hasOwnKey: true,
      status: "ok", error: "", fingerprint: "SHA256:test", lastCheckedAt: 123,
    })).toEqual(expect.objectContaining({
      name: "New", host: "new.example", port: 2222, user: "bob", dir: "/srv", hasOwnKey: true,
      status: "ok", error: "", fingerprint: "SHA256:test", lastCheckedAt: 123,
    }));
    expect(hosts.update("h", {})).toEqual(expect.objectContaining({ name: "New", status: "ok" }));
  });

  it("returns undefined for a missing update and deletes only owned rows", () => {
    // Protects account isolation when a stale host id is updated or deleted after logout.
    const hosts = repo();
    hosts.create({ id: "h", name: "Host", host: "example", user: "alice" });
    expect(hosts.update("missing", { name: "Nope" })).toBeUndefined();
    expect(hosts.delete("missing")).toBe(false);
    expect(hosts.delete("h")).toBe(true);
    expect(hosts.get("h")).toBeUndefined();
  });

  it("rejects an unknown persisted status instead of returning an unsafe host", () => {
    // Protects the SSH scheduler from acting on a status value introduced by a newer build.
    const db = {
      prepare: () => ({
        get: () => ({
          id: "h", name: "Host", host: "example", port: 22, user_name: "alice", dir: "~",
          has_own_key: 0, status: "future", error: null, fingerprint: null, last_checked_at: null,
        }),
      }),
    } as unknown as DatabaseSync;
    expect(() => new HostsRepo(db).get("h")).toThrow("unknown host status in database: future");
  });

  it("keeps what a machine has and its login PATH, and drops a profile that is not one", () => {
    const hosts = repo();
    hosts.create({ id: "h", name: "H", host: "h.example", user: "alice" });
    const profile = { os: "macOS 26.5", arch: "arm64", tools: ["git"], claude: false };
    expect(hosts.update("h", { profile, loginPath: "/opt/homebrew/bin:/usr/bin" })).toEqual(
      expect.objectContaining({ profile, loginPath: "/opt/homebrew/bin:/usr/bin" }),
    );
    const cleared = hosts.update("h", { profile: null, loginPath: null });
    expect(cleared?.profile).toBeUndefined();
    expect(cleared?.loginPath).toBeUndefined();
  });

  it("keeps the machine a host is reached through, and clears it", () => {
    const hosts = repo();
    hosts.create({ id: "jump", name: "J", host: "j.example", user: "alice" });
    expect(hosts.create({ id: "inner", name: "I", host: "10.0.0.5", user: "alice", via: "jump" }).via).toBe("jump");
    expect(hosts.update("inner", { via: null })?.via).toBeUndefined();
  });
});

