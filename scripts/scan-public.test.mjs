import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { describe, test } from "node:test";
import { allowKey, excludedRefPattern, secretLooking } from "./scan-public.mjs";

const scanner = fileURLToPath(new URL("scan-public.sh", import.meta.url));

// Every sample is invented and assembled at run time, so this file passes the scan it tests.
const j = (...parts) => parts.join("");
const ip = (...octets) => octets.join(".");
const at = (user, domain) => `${user}@${domain}`;
const home = (user) => ["", "Users", user, "code"].join("/");
const FAKE_USER = j("mallo", "ry7");
const FAKE_HOST = j("mallory7de", "Mac-mini");

/** Writes `files` into a fresh directory; Buffers are written as they are. */
function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "pibot-scan-test-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

function run(root, ...args) {
  const result = spawnSync("bash", [scanner, root, ...args], { encoding: "utf8" });
  return { status: result.status, output: result.stdout + result.stderr };
}

function scan(files, ...args) {
  return run(tree(files), ...args);
}

/** Asserts `text` in a file is reported under `label`, and that a safe twin is not. */
function flags(label, bad, safe, path = "src/a.ts") {
  const hit = scan({ [path]: `${bad}\n` });
  assert.equal(hit.status, 1, `${label} should report: ${bad}\n${hit.output}`);
  assert.match(hit.output, new RegExp(`${path.replaceAll(".", "\\.")}:1:${label}：`, "u"));
  for (const text of safe) {
    const clean = scan({ [path]: `${text}\n` });
    assert.equal(clean.status, 0, `${label} should pass: ${text}\n${clean.output}`);
  }
}

describe("safe content passes", () => {
  test("placeholders, loopback, documentation ranges and examples", () => {
    const { status, output } = scan({
      "src/a.ts": [
        `const lan = "${ip(192, 168, 1, 10)}"; const docs = "${ip(203, 0, 113, 9)}"; const local = "${ip(127, 0, 0, 1)}";`,
        `const doc2 = "${ip(192, 0, 2, 7)}"; const doc3 = "${ip(198, 51, 100, 4)}"; const host = "localhost";`,
        `const ua = "Chrome/${ip(134, 0, 0, 0)} Safari"; const cgnat = "${ip(100, 100, 100, 200)}";`,
        `const v6 = ["::1", "fe80::1", "fd00::1", "${j("2001", ":db8::", "1")}"];`,
        `const author = "${at("noreply", "badbot.dev")}"; const mail = "${at("ops", "example.com")}"; const box = "${at("pibot", "localhost")}";`,
        `const meta = "${j("metadata.google", ".internal")}"; const svg = "M3.36.96.1-.75.4";`,
        `const password: string = input.password; const token = makeToken(); const apiKey = config?.apiKey;`,
        `const fixture = { password: "correct-horse-1", apiKey: "test-key-local" };`,
        `const temp = "${j("/var/fold", "ers/x/pibot.log")}"; const win = "${j("C:\\\\", "Users\\\\you\\\\data")}";`,
        `const integrity = "sha512-VXkI8SgTPoXhCnc05mAbCdEfGh"; // QQ 和微信都行`,
      ].join("\n"),
      "docs/deploy.md": [
        `- ${["", "home", "you", "code"].join("/")}:/data/workspace and ${["", "home", "dev"].join("/")} and ${home("me")}`,
        "Open https://github.com/settings/tokens to make a token.",
      ].join("\n"),
    });
    assert.equal(status, 0, output);
    assert.match(output, /扫描命中：0 条/u);
  });
});

describe("text rules report personal and machine data", () => {
  test("emails, including ones without a public domain", () => {
    flags("邮箱", `const who = "${at("someone", "gmail.com")}";`, [`const who = "${at("someone", "example.org")}";`]);
    flags("本地邮箱", `author ${at("qa", j("box", ".local"))}`, [`author ${at("qa", "localhost")}`]);
  });

  test("home-directory paths on macOS, Linux, WSL and Windows", () => {
    flags("本机路径", `clone into ${home(FAKE_USER)}`, [`clone into ${home("you")}`], "README.md");
    flags("本机路径", `see ${j("/mnt/c/Users/", FAKE_USER, "/Desktop")}`, [`see ${j("/mnt/c/Users/", "me", "/Desktop")}`], "notes.txt");
    flags("Windows 路径", `path ${j("C:\\", "Users\\", FAKE_USER, "\\Desktop")}`, [`path ${j("C:\\", "Users\\", "you", "\\Desktop")}`], "notes.txt");
    flags("Windows 路径", `const p = "${j("D:\\\\", "Users\\\\", FAKE_USER)}";`, [`const p = "${j("D:\\\\", "Users\\\\", "%USERNAME%")}";`]);
    flags("macOS 本机路径", `disk ${j("/Volumes/", FAKE_USER, "-backup")}`, [`disk ${j("/Volumes/", "BadBot")}`], "notes.txt");
    flags("macOS 本机路径", `tmp ${j("/private/var/folders/", "fg/", "my4y7b151435hh6mbpygw", "rc0000gn/T")}`, [`tmp ${j("/var/folders/", "x/", "y")}`], "notes.txt");
  });

  test("host names: single-label .local, .internal, .lan and Mac or Windows machine names", () => {
    flags("本地主机名", `ssh ${j(FAKE_HOST, ".local")}`, ["ssh localhost"]);
    flags("本地主机名", `db ${j("nas-prod", ".internal")}`, [`db ${j("metadata.google", ".internal")}`]);
    flags("本地主机名", `router ${j("gw", ".lan")}`, ["router gateway"]);
    flags("机器名", `built on ${FAKE_HOST}`, ["built on a Mac mini"]);
    flags("机器名", `host ${j("DESKTOP-", "7Q2KX9A")}`, ["host DESKTOP"]);
  });

  test("phone numbers and chat handles", () => {
    flags("手机号", `call ${j("138", "0013", "8000")}`, ["build 1380013800012", "id 23800138000"]);
    flags("手机号", `call ${j("+86 ", "139-1234-", "5678")}`, ["call 139"]);
    flags("社交账号", `QQ：${j("1234", "56789")}`, ["QQ 群里说"]);
    flags("社交账号", `微信号: ${j("mallory", "_2026")}`, ["微信支付"]);
  });

  test("public IPv4 and IPv6", () => {
    flags("公网 IP", `ssh root@host  # ${ip(47, 96, 12, 8)}.`, [`ssh root@host  # ${ip(10, 0, 0, 8)}.`], "docs/deploy.md");
    flags("公网 IPv6", `listen ${j("2408:", "8000:aa11", "::1")}`, ["listen fe80::1", `listen ${j("2001:", "db8:", "aa11::1")}`]);
  });

  test("tunnel and temporary domains", () => {
    for (const host of [j("box.tail1234", ".ts", ".net"), j("cz-bot", ".trycloudflare.com"), j("abc", ".ngrok-free.app"), j("demo", ".loca.lt"), j("me", ".cpolar.top")]) {
      flags("隧道域名", `open https://${host}/`, ["open https://badbot.cc/"]);
    }
  });

  test("repositories other than the public one", () => {
    const { status, output } = scan({ "docs/a.md": `${j("git@", "github.com:", FAKE_USER, "/private-notes.git")}\nhttps://github.com/${j(FAKE_USER, "/pibot")}\n${j("https://github", ".com/owner1/badbot")}\n` }, "--public-repo", "owner1/badbot");
    assert.equal(status, 1);
    assert.match(output, /docs\/a\.md:1:仓库地址：/u);
    assert.match(output, /docs\/a\.md:2:仓库地址：/u);
    assert.doesNotMatch(output, /:3:/u);
    assert.doesNotMatch(output, /邮箱/u, "an SSH remote is a repository, not an email");
  });

  test("key shapes, JWTs, credential assignments and long hex strings", () => {
    flags("密钥形状", `const key = "${j("sk-", "abcdefghijklmnop")}";`, [`const key = "${j("sk", "_abcdefghijklmnop")}";`]);
    flags("JWT", `Authorization: Bearer ${j("eyJhbGciOiJIUzI1NiJ9", ".eyJzdWIiOiIxMjM0NTY3ODkwIn0", ".SflKxwRJSMeKKF2QT4fwpMeJf36POk6y")}`, ["Authorization: Bearer <token>"], "notes.txt");
    flags("凭据赋值", `${j("pass", "word")}: ${j("hunter2", "SuperSecret")}`, [`${j("pass", "word")}: correct-horse-battery`], "config.yml");
    flags("凭据赋值", `const ${j("api", "Key")} = "${j("Zq8", "xW2pLm4Rt7Kv9")}";`, [`const ${j("api", "Key")} = "\${process.env.KEY}";`]);
    flags("长十六进制串", `hmac = ${j("4f8c2b1e9a7d", "3c5b0f6e2d1a8c7b", "1e2f")}`, [`see /commit/${j("4f8c2b1e9a7d", "3c5b0f6e2d1a8c7b4f8c2b1e")}`], "notes.txt");
    flags("私钥", `const k = "${j("-----BEGIN OPENSSH ", "PRIVATE KEY-----")}\\nAAAA";`, ['const k = "BEGIN OPENSSH PRIVATE KEY is the header";']);
  });

  test("credential values a person types for a test are not secrets", () => {
    assert.equal(secretLooking("correct-horse-1"), false);
    assert.equal(secretLooking("a-new-password-123"), false);
    assert.equal(secretLooking("${process.env.TOKEN}"), false);
    assert.equal(secretLooking("hunter2SuperSecret"), true);
    assert.equal(secretLooking("9f8e7d6c5b4a3f2e1d0c"), true);
  });
});

describe("structure", () => {
  test("references to excluded paths are reported in every text file, not just code and Markdown", () => {
    const exclude = `${j("docs/", "archive/")}\ndocs/screenshots/*\nAGENTS.md\n`;
    for (const path of ["notes.txt", "data.json", "page.html", "style.css", "src/a.ts"]) {
      const { status, output } = scan({ "scripts/public-exclude.txt": exclude, [path]: `see ${j("docs/", "archive/", "PLAN.md")}\n` });
      assert.equal(status, 1, path);
      assert.match(output, /被排除路径引用/u);
    }
    const kept = scan({ "scripts/public-exclude.txt": exclude, "README.md": `![x](${j("docs/screenshots/", "readme/a.jpg")}) see AGENTS.md\n` });
    assert.equal(kept.status, 0, kept.output);
    const dropped = scan({ "scripts/public-exclude.txt": exclude, "a.cjs": `const dir = "${j("docs/screenshots/", "m16")}";\n` });
    assert.equal(dropped.status, 1);
    assert.equal(excludedRefPattern("# only comments\n"), undefined);
  });

  test("the license notices and the lockfile are scanned, with reviewed entries allowed one by one", () => {
    const upstream = at("author", "upstream-lib.io");
    const files = { "THIRD_PARTY_NOTICES.md": `Copyright ${upstream}\n`, "pnpm-lock.yaml": `  tarball: ${home(FAKE_USER)}/x.tgz\n` };
    const before = scan(files);
    assert.equal(before.status, 1);
    assert.match(before.output, /THIRD_PARTY_NOTICES\.md:1:邮箱/u);
    assert.match(before.output, /pnpm-lock\.yaml:1:本机路径/u);
    const allow = `${allowKey("email", "THIRD_PARTY_NOTICES.md", upstream)} email THIRD_PARTY_NOTICES.md\n`;
    const after = scan({ ...files, "scripts/public-scan-allow.txt": allow });
    assert.equal(after.status, 1, "only the reviewed email is allowed");
    assert.doesNotMatch(after.output, /THIRD_PARTY_NOTICES/u);
    assert.match(after.output, /pnpm-lock\.yaml:1:本机路径/u);
  });

  test("an allowed fixture value covers that exact value only, not the rest of its line", () => {
    const fixture = j("sk-", "live");
    const allow = `${allowKey("key-shape", "src/a.test.ts", fixture)} key-shape src/a.test.ts\n`;
    const same = scan({ "src/a.test.ts": `write('{"key":"${fixture}"}');\n`, "scripts/public-scan-allow.txt": allow });
    assert.equal(same.status, 0, same.output);
    const added = scan({ "src/a.test.ts": `write('{"key":"${fixture}"}'); const real = "${j("sk-", "proj-abcdefghijkl")}";\n`, "scripts/public-scan-allow.txt": allow });
    assert.equal(added.status, 1);
    assert.match(added.output, /密钥形状：sk-p/u);
    const elsewhere = scan({ "src/b.test.ts": `write('{"key":"${fixture}"}');\n`, "scripts/public-scan-allow.txt": allow });
    assert.equal(elsewhere.status, 1, "an entry is tied to its file");
    const malformed = scan({ "scripts/public-scan-allow.txt": `${fixture} key-shape src/a.test.ts\n` });
    assert.equal(malformed.status, 64, "the allow file holds hashes only");
  });

  test("file and folder names are scanned", () => {
    for (const path of [j("notes/", FAKE_HOST, ".md"), j("logs/", "138", "0013", "8000", ".txt"), j("hosts/", "nas", ".internal", "/a.md")]) {
      const { status, output } = scan({ [path]: "fine\n" });
      assert.equal(status, 1, path);
      assert.match(output, new RegExp(`${path.split("/")[0]}/.*:0:`, "u"));
    }
  });

  test("identity words come from the repository history and are matched without being stored", () => {
    const repo = mkdtempSync(join(tmpdir(), "pibot-scan-repo-"));
    const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    git("init", "-q");
    writeFileSync(join(repo, "a.md"), `moved from ${j("/home/", "zed", "-0202")}/old\n`);
    git("add", "-A");
    execFileSync("git", ["-C", repo, "-c", "user.name=mallory7", "-c", `user.email=${at("mallory7", j(FAKE_HOST, ".local"))}`, "commit", "-qm", "x"]);
    for (const [text, word] of [["thanks mallory7 for this", "mallory7"], [`the ${j("zed", "-0202")} pack`, "zed-0202"], [`on ${FAKE_HOST} only`, FAKE_HOST]]) {
      const { status, output } = scan({ "docs/a.md": `${text}\n` }, "--repo", repo);
      assert.equal(status, 1, text);
      assert.match(output, new RegExp(`身份词：${word}`, "iu"));
    }
    const owner = scan({ "docs/a.md": "maintained by mallory7\n" }, "--repo", repo, "--public-repo", "mallory7/badbot");
    assert.equal(owner.status, 0, "the public repository's owner is public by design");
    execFileSync("git", ["-C", repo, "-c", "user.name=git stash", "-c", "user.email=git@stash", "commit", "-q", "--allow-empty", "-m", "stash"]);
    const neutral = scan({ "docs/a.md": "run as root, dev or pibot; git stash first\n" }, "--repo", repo);
    assert.equal(neutral.status, 0, neutral.output);
  });

  test("internal words are warnings (exit 2), read from the repository and never from the tree", () => {
    const repo = tree({ "scripts/public-scan-private.txt": "# internal\nzebracorn\n" });
    execFileSync("git", ["-C", repo, "init", "-q"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "x"]);
    const { status, output } = scan({ "src/a.ts": "// from the zebracorn notes\n" }, "--repo", repo);
    assert.equal(status, 2, output);
    assert.match(output, /需要人看一眼/u);
    assert.match(output, /内部词：zebracorn/u);
  });
});

// ───────── images ─────────

function tiff(entries, gps = []) {
  // Big-endian TIFF: header, IFD0 at 8, then the GPS IFD and ASCII values.
  const ifd0Size = 2 + entries.length * 12 + 4;
  const gpsOffset = 8 + ifd0Size;
  const gpsSize = 2 + gps.length * 12 + 4;
  let dataOffset = gpsOffset + gpsSize;
  const head = Buffer.from("MM\0*\0\0\0\x08", "latin1");
  const ifd = Buffer.alloc(ifd0Size);
  const data = [];
  ifd.writeUInt16BE(entries.length, 0);
  entries.forEach(([tag, value], i) => {
    const at = 2 + i * 12;
    ifd.writeUInt16BE(tag, at);
    if (tag === 0x8825) {
      ifd.writeUInt16BE(4, at + 2);
      ifd.writeUInt32BE(1, at + 4);
      ifd.writeUInt32BE(gpsOffset, at + 8);
    } else {
      const text = Buffer.from(`${value}\0`, "latin1");
      ifd.writeUInt16BE(2, at + 2);
      ifd.writeUInt32BE(text.length, at + 4);
      ifd.writeUInt32BE(dataOffset, at + 8);
      data.push(text);
      dataOffset += text.length;
    }
  });
  const gpsIfd = Buffer.alloc(gpsSize);
  gpsIfd.writeUInt16BE(gps.length, 0);
  gps.forEach((tag, i) => {
    gpsIfd.writeUInt16BE(tag, 2 + i * 12);
    gpsIfd.writeUInt16BE(1, 4 + i * 12);
    gpsIfd.writeUInt32BE(4, 6 + i * 12);
  });
  return Buffer.concat([head, ifd, gpsIfd, ...data]);
}

function jpeg(segments) {
  const parts = [Buffer.from([0xff, 0xd8])];
  for (const [marker, body] of segments) {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(body.length + 2);
    parts.push(Buffer.from([0xff, marker]), length, body);
  }
  parts.push(Buffer.from([0xff, 0xda, 0, 2]), Buffer.from("pixels"), Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}

function png(chunks) {
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
  for (const [type, body] of [["IHDR", Buffer.alloc(13)], ...chunks, ["IEND", Buffer.alloc(0)]]) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length);
    parts.push(length, Buffer.from(type, "latin1"), body, Buffer.alloc(4));
  }
  return Buffer.concat(parts);
}

function webp(chunks) {
  const body = Buffer.concat(chunks.map(([type, data]) => {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(data.length);
    return Buffer.concat([Buffer.from(type, "latin1"), size, data, Buffer.alloc(data.length % 2)]);
  }));
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length + 4);
  return Buffer.concat([Buffer.from("RIFF", "latin1"), size, Buffer.from("WEBP", "latin1"), body]);
}

const exif = (t) => Buffer.concat([Buffer.from("Exif\0\0", "latin1"), t]);
const reviewed = (path, buffer) => `${createHash("sha256").update(buffer).digest("hex")}  ${path}\n`;

describe("image metadata", () => {
  test("GPS, serial numbers and paths in JPEG Exif, XMP and comments are reported", () => {
    const gpsShot = jpeg([[0xe1, exif(tiff([[0x8825, 0], [0xc62f, "SN-0042-7788"]], [0]))]]);
    const xmpShot = jpeg([[0xe1, Buffer.from(`http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>${home(FAKE_USER)}/shot.png</x:xmpmeta>`)]]);
    const commentShot = jpeg([[0xfe, Buffer.from(`saved on ${j(FAKE_HOST, ".local")}`)]]);
    const { status, output } = scan({ "a.jpg": gpsShot, "b.jpg": xmpShot, "c.jpg": commentShot });
    assert.equal(status, 1);
    assert.match(output, /a\.jpg:0:图片 GPS/u);
    assert.match(output, /a\.jpg:0:图片设备序列号：SN-0042-7788/u);
    assert.match(output, /b\.jpg:0:本机路径/u);
    assert.match(output, /c\.jpg:0:本地主机名/u);
  });

  test("PNG text chunks (plain, compressed, international) and WebP XMP are read", () => {
    const path = `${home(FAKE_USER)}/shot.png`;
    const text = png([["tEXt", Buffer.from(`Comment\0${path}`, "latin1")]]);
    const ztxt = png([["zTXt", Buffer.concat([Buffer.from("Comment\0\0", "latin1"), deflateSync(path)])]]);
    const itxt = png([["iTXt", Buffer.concat([Buffer.from("XML:com.adobe.xmp\0\0\0\0\0", "latin1"), Buffer.from(path)])]]);
    const xmp = webp([["XMP ", Buffer.from(path)]]);
    const { output } = scan({ "a.png": text, "b.png": ztxt, "c.png": itxt, "d.webp": xmp });
    for (const name of ["a.png", "b.png", "c.png", "d.webp"]) assert.match(output, new RegExp(`${name.replace(".", "\\.")}:0:本机路径`, "u"));
  });

  test("a clean image passes once reviewed; until then it is a warning", () => {
    const clean = jpeg([[0xe1, exif(tiff([[0x0131, "BadBot capture"]]))]]);
    const pending = scan({ "docs/shot.jpg": clean });
    assert.equal(pending.status, 2, pending.output);
    assert.match(pending.output, /docs\/shot\.jpg:0:截图未经人工确认/u);
    const done = scan({ "docs/shot.jpg": clean, "scripts/public-images-reviewed.txt": reviewed("docs/shot.jpg", clean) });
    assert.equal(done.status, 0, done.output);
  });

  test("strings inside other binaries are checked for paths and host names", () => {
    const icon = Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from(`build ${home(FAKE_USER)}/icons`), Buffer.from([0, 0])]);
    const { status, output } = scan({ "app.icns": icon });
    assert.equal(status, 1);
    assert.match(output, /app\.icns:0:本机路径/u);
  });
});

describe("output", () => {
  test("--json lists findings and warnings with their rule", () => {
    const { status, output } = scan({ "src/a.ts": `const who = "${at("someone", "gmail.com")}";\n` }, "--json");
    assert.equal(status, 1);
    const parsed = JSON.parse(output);
    assert.equal(parsed.findings[0].rule, "email");
    assert.equal(parsed.findings[0].line, 1);
    assert.deepEqual(parsed.warnings, []);
  });

  test("--print-allow prints entries that make the same tree pass", () => {
    const files = { "src/a.test.ts": `const key = "${j("sk-", "fixture-value")}";\n` };
    const root = tree(files);
    const result = spawnSync("bash", [scanner, root, "--print-allow"], { encoding: "utf8" });
    assert.match(result.stdout, /^[0-9a-f]{64} key-shape src\/a\.test\.ts$/mu);
    mkdirSync(join(root, "scripts"), { recursive: true });
    writeFileSync(join(root, "scripts/public-scan-allow.txt"), result.stdout);
    assert.equal(run(root).status, 0);
  });

  test("a missing directory or an unknown flag is a usage error", () => {
    assert.equal(run(join(tmpdir(), "pibot-scan-missing")).status, 64);
    assert.equal(run(tree({ "a.md": "x\n" }), "--nope").status, 64);
  });
});
