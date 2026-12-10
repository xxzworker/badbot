import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { passwordCommand, runCommand } from "./tenants.mjs";

function root() {
  return mkdtempSync(join(tmpdir(), "pibot-tenants-test-"));
}

function read(rootPath, file) {
  return readFileSync(join(rootPath, "deploy/tenants", file), "utf8");
}

test("add is idempotent and generates isolated services and Caddy sites", () => {
  const rootPath = root();
  const first = runCommand(rootPath, ["add", "alice", "--domain", "art.example.com"]);
  assert.match(first, /pibot-alice/);
  const compose = read(rootPath, "compose.yml");
  const caddy = read(rootPath, "Caddyfile");
  assert.match(compose, /pibot-alice:/u);
  assert.match(compose, /pibot-alice-data:/u);
  assert.match(compose, /image: \$\{PIBOT_IMAGE:-pibot:latest\}/u);
  assert.match(compose, /PIBOT_TRUST_PROXY: \$\{PIBOT_TRUST_PROXY:-127\.0\.0\.1,172\.16\.0\.0\/12\}/u);
  assert.doesNotMatch(compose.slice(compose.indexOf("  pibot-alice:"), compose.indexOf("  caddy:")), /ports:/u);
  assert.match(caddy, /alice\.art\.example\.com \{\n    reverse_proxy pibot-alice:8787/u);

  const snapshot = `${read(rootPath, "tenants.json")}\n${compose}\n${caddy}`;
  const second = runCommand(rootPath, ["add", "alice", "--domain", "art.example.com"]);
  assert.match(second, /租户已存在/u);
  assert.equal(`${read(rootPath, "tenants.json")}\n${read(rootPath, "compose.yml")}\n${read(rootPath, "Caddyfile")}`, snapshot);
});

test("the first person names the domain, the rest share it", () => {
  const rootPath = root();
  assert.throws(() => runCommand(rootPath, ["add", "bob"]), /第一次添加要带域名/u);
  runCommand(rootPath, ["add", "bob", "--domain", "art.example.com"]);
  runCommand(rootPath, ["add", "alice"]);
  assert.equal(runCommand(rootPath, ["list"]), "alice.art.example.com\nbob.art.example.com");
});

test("remove and list regenerate all outputs", () => {
  const rootPath = root();
  runCommand(rootPath, ["add", "bob", "--domain", "example.com"]);
  runCommand(rootPath, ["add", "alice"]);
  assert.equal(runCommand(rootPath, ["list"]), "alice.example.com\nbob.example.com");
  assert.match(runCommand(rootPath, ["remove", "alice"]), /已移除/u);
  assert.doesNotMatch(read(rootPath, "compose.yml"), /pibot-alice:/u);
  assert.match(read(rootPath, "compose.yml"), /pibot-bob:/u);
  assert.match(read(rootPath, "Caddyfile"), /bob\.example\.com/u);
});

test("invalid names and domains are rejected", () => {
  const rootPath = root();
  assert.throws(() => runCommand(rootPath, ["add", "Bad", "--domain", "example.com"]), /名称必须/u);
  assert.throws(() => runCommand(rootPath, ["add", "ok", "--domain", "not a domain"]), /域名必须/u);
});

test("password validates the tenant and builds an interactive docker command", () => {
  const rootPath = root();
  runCommand(rootPath, ["add", "alice", "--domain", "example.com"]);
  let called;
  assert.equal(
    runCommand(rootPath, ["password", "alice"], {
      runPassword: (cwd, name) => {
        called = [cwd, name];
      },
    }),
    "",
  );
  assert.deepEqual(called, [rootPath, "alice"]);
  assert.deepEqual(passwordCommand("alice"), [
    "compose",
    "-f",
    "deploy/tenants/compose.yml",
    "exec",
    "pibot-alice",
    "node",
    "packages/server/dist/admin.js",
    "set-password",
  ]);
  assert.throws(() => runCommand(rootPath, ["password", "missing"]), /租户不存在：missing/u);
});
