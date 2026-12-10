#!/usr/bin/env node
// Privacy scan for a public source tree. Reports anything that could identify a person or a machine
// (emails, home-directory paths, host names, phone numbers, public IPs, tunnel domains, private repos,
// key- and credential-shaped strings), links to paths the export drops, file names, and image metadata.
//
// Usage: node scripts/scan-public.mjs <dir> [--repo <git dir>] [--public-repo owner/name] [--json] [--print-allow]
//   --repo         derive identity words (author names, email local parts, host names, user names in
//                  absolute paths) from that repository's whole history; nothing personal is stored here
//   --public-repo  the repository the tree is published as; its owner is public by design
//   --json         machine-readable output
//   --print-allow  print allow-list entries for every current finding (stdout) after a review (stderr)
// Exit: 0 clean, 1 findings, 2 only warnings (need a human look), 64 usage error.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { isIPv6 } from "node:net";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

export const LABELS = {
  email: "邮箱",
  "email-local": "本地邮箱",
  "path-home": "本机路径",
  "path-windows": "Windows 路径",
  "path-macos": "macOS 本机路径",
  "host-local": "本地主机名",
  "host-machine": "机器名",
  identity: "身份词",
  phone: "手机号",
  social: "社交账号",
  ipv4: "公网 IP",
  ipv6: "公网 IPv6",
  tunnel: "隧道域名",
  repo: "仓库地址",
  "key-shape": "密钥形状",
  "private-key": "私钥",
  jwt: "JWT",
  credential: "凭据赋值",
  "hex-secret": "长十六进制串",
  "excluded-ref": "被排除路径引用",
  "image-gps": "图片 GPS",
  "image-serial": "图片设备序列号",
  "internal-word": "内部词",
  "image-unreviewed": "截图未经人工确认",
};

const WARNING_RULES = new Set(["internal-word", "image-unreviewed"]);

/** Config the scanner reads instead of scanning: hashes only, validated line by line. */
const CONFIG_FILES = new Set(["scripts/public-scan-allow.txt", "scripts/public-images-reviewed.txt"]);

// Stand-ins used in docs and tests; never a person.
const PLACEHOLDER_USERS = new Set([
  "me", "you", "你", "dev", "u", "root", "ubuntu", "pibot", "badbot", "alice", "bob", "box", "user", "username",
  "runner", "admin", "test", "node", "app", "name", "someone", "example", "x", "<name>", "<you>", "用户名", "public", "default",
]);
const NEUTRAL_IDENTITIES = new Set([
  ...PLACEHOLDER_USERS, "worker", "qa", "pi", "coordinator", "github", "noreply", "dependabot", "dependabot[bot]", "bot",
  "local", "localhost", "localdomain", "users", "contributors", "web-flow", "actions", "github-actions", "github-actions[bot]",
  // Some tools record stashes and their reflog entries as "git stash <git@stash>"; that names git, not a person.
  "git", "stash",
]);
// Reserved for documentation (RFC 2606 / 6761) and never routable mail.
const RESERVED_TLDS = new Set(["example", "test", "invalid", "localhost"]);
// GitHub paths that look like owner/repo but are site pages.
const GITHUB_PAGES = new Set([
  "settings", "orgs", "organizations", "features", "marketplace", "sponsors", "apps", "login", "notifications", "topics",
  "collections", "about", "pricing", "security", "site", "contact", "enterprise", "explore", "search", "new", "codespaces",
  "user-attachments", "advisories", "customer-stories", "readme",
]);
// Host names that are public conventions, not somebody's machine.
const PUBLIC_INTERNAL_HOSTS = new Set(["metadata.google.internal"]);

const TEXT_RULES = [];
function rule(name, pattern, accept = () => true) {
  TEXT_RULES.push({ name, pattern, accept });
}

function allowedEmail(email) {
  const lower = email.toLowerCase();
  const domain = lower.slice(lower.lastIndexOf("@") + 1);
  const tld = domain.slice(domain.lastIndexOf(".") + 1);
  return (
    lower.startsWith("noreply@") ||
    lower.endsWith("@users.noreply.github.com") ||
    lower.startsWith("security@") ||
    ["example.com", "example.org", "example.net"].includes(domain) ||
    RESERVED_TLDS.has(tld)
  );
}

function allowedHomePath(path) {
  const user = path.replace(/^\/mnt\/c\/Users\//u, "").replace(/^\/(?:Users|home)\//u, "").split("/")[0] ?? "";
  return PLACEHOLDER_USERS.has(user);
}

function ipv4Allowed(address) {
  const [a, b, c, d] = address.split(".").map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (b === 0 && c === 0 && d === 0) return true;
  return ["1.1.1.1", "8.8.8.8", "8.8.4.4", "1.2.3.4", "93.184.216.34"].includes(address);
}

function validIpv4(address) {
  return address.split(".").every((octet) => /^(?:0|[1-9]\d{0,2})$/u.test(octet) && Number(octet) <= 255);
}

/** Global unicast (2000::/3) outside the documentation ranges 2001:db8::/32 and 3fff::/20. */
function publicIpv6(address) {
  if (!isIPv6(address)) return false;
  const first = Number.parseInt(address.split(":")[0] || "0", 16);
  if (first < 0x2000 || first > 0x3fff) return false;
  if (/^2001:0?db8:/iu.test(address)) return false;
  return !(first === 0x3fff && Number.parseInt(address.split(":")[1] || "0", 16) < 0x1000);
}

function entropy(text) {
  const counts = new Map();
  for (const ch of text) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) bits -= (n / text.length) * Math.log2(n / text.length);
  return bits;
}

const PLACEHOLDER_VALUE = /test|fake|dummy|example|sample|placeholder|changeme|your|xxx|\*\*\*|\.\.\.|redacted|<|\$\{|^\$|^process\.|^env\.|^import\.meta/iu;

/** A credential value that a person would not type as a stand-in: mixed classes or high entropy. */
export function secretLooking(value) {
  if (PLACEHOLDER_VALUE.test(value)) return false;
  // Code, not a literal: identifiers, member access and calls.
  if (/^[A-Za-z_$][\w$]*(?:\??\.[\w$]+)*!?(?:\(|$)/u.test(value) && !/\d/u.test(value)) return false;
  // A JSX expression or an object literal.
  if (value.startsWith("{")) return false;
  // Hyphenated words and short numbers ("correct-horse-1"): typed by a person for a test.
  if (value.split(/[-_.]/u).every((part) => /^[A-Za-z]{0,12}$/u.test(part) || /^\d{1,6}$/u.test(part))) return false;
  const classes = [/[a-z]/u, /[A-Z]/u, /\d/u].filter((re) => re.test(value)).length;
  return (value.length >= 8 && classes >= 3) || (value.length >= 16 && entropy(value) >= 3.5);
}

// Not followed by ":path/": that is an SSH remote, which the repo rule judges.
rule("email", /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@\p{L}[\p{L}\p{N}.-]*\.\p{L}{2,}(?![\p{L}\p{N}-]|:[\w.-]+\/)/gu, (m) => !allowedEmail(m));
// user@localhost names nobody; .local, .lan and .internal domains name a machine on somebody's network.
rule("email-local", /(?<![\w.+-])[\w.+-]+@(?:local|[\w-]+(?:\.[\w-]+)*\.(?:local|lan|internal))(?![\w.-])/gu);
rule("path-home", /\/mnt\/c\/Users\/[^\s"'`<>),;:\\]+|\/(?:Users|home)\/[^\s"'`<>),;:/\\]+/gu, (m) => !allowedHomePath(m));
rule(
  "path-windows",
  /[A-Za-z]:(?:\\{1,2}|\/)(?:Users|Documents and Settings)(?:\\{1,2}|\/)[^\\/\s"'`<>]+/gu,
  (m) => !PLACEHOLDER_USERS.has(m.split(/[\\/]+/u)[2]?.toLowerCase() ?? "") && !/^%\w+%$/u.test(m.split(/[\\/]+/u)[2] ?? ""),
);
rule(
  "path-macos",
  /\/Volumes\/[^\s"'`<>/]*[^\s"'`<>/.,;:]|\/(?:private\/)?var\/folders\/[a-z0-9_]{2}\/[a-z0-9_]{20,}/gu,
  // The app's own disk image mounts as /Volumes/BadBot.
  (m) => m !== "/Volumes/BadBot",
);
rule(
  "host-local",
  /(?<![\w.@-])[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:local|internal|lan|home\.arpa)(?![\w-])/gu,
  (m) => !PUBLIC_INTERNAL_HOSTS.has(m.toLowerCase()),
);
rule("host-machine", /\b[A-Za-z0-9]+(?:de|s|-)(?:MacBook(?:-Pro|-Air)?|Mac-?mini|Mac-?Pro|Mac-?Studio|iMac)\b|\b(?:DESKTOP|LAPTOP)-[A-Z0-9]{7}\b/gu);
rule("phone", /(?<![\w+])(?:\+?86[- ]?)?1[3-9]\d(?:[- ]?\d{4}){2}(?![\w])/gu);
// A label, then a separator, then the number or id: bare "VX…" also occurs inside base64.
rule(
  "social",
  /(?:(?<![A-Za-z0-9])(?:QQ|qq)|QQ群)\s*号?\s*[:：]\s*[1-9]\d{4,10}(?!\d)|(?:微信|(?<![A-Za-z0-9])(?:WeChat|wechat|VX|vx))\s*号?\s*[:：]\s*[A-Za-z][-_A-Za-z0-9]{5,19}(?![\w])/gu,
);
rule("ipv4", /(?<![\w.-])(?:\d{1,3}\.){3}\d{1,3}(?![\w-]|\.\d)/gu, (m) => validIpv4(m) && !ipv4Allowed(m));
rule("ipv6", /(?<![\w:.])(?:[0-9A-Fa-f]{1,4}:){1,7}:?(?:[0-9A-Fa-f]{1,4}(?::|(?![\w:])))*(?![\w:])/gu, (m) => publicIpv6(m.replace(/:$/u, "")));
rule(
  "tunnel",
  /[\w-]+(?:\.[\w-]+)*\.(?:ts\.net|trycloudflare\.com|ngrok(?:-free)?\.(?:io|app|dev)|loca\.lt|serveo\.net|localhost\.run|lhr\.life|pinggy\.(?:io|link)|cpolar\.(?:top|cn|io)|natappfree\.cc)(?![\w-])/gu,
);
rule("key-shape", /(?<![\w])(?:sk-(?:ant-)?[\w-]{4,}|xai-[\w-]{4,}|AIza[\w-]{8,}|ghp_[\w-]{8,}|gho_[\w-]{8,}|github_pat_[\w-]{8,}|glpat-[\w-]{8,}|xox[abpr]-[\w-]{8,}|AKIA[\w-]{8,}|\d{8,10}:[\w-]{20,})/gu);
rule("private-key", /-----BEGIN[ A-Z]*PRIVATE KEY-----?(?:(?!-----END)[^"'`])*(?:-----END[ A-Z]*PRIVATE KEY-----)?/gu);
rule("jwt", /eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}/gu);
rule(
  "credential",
  /(?<![\w])[A-Za-z_]*(?:password|passwd|secret|token|api[_-]?key|apikey|access[_-]?key|credential)["']?\s*[:=]\s*["'`]?([^\s"'`,;)]{8,})/giu,
  (_m, groups) => secretLooking(groups[0] ?? ""),
);
rule("hex-secret", /(?<![\w/-])(?:[0-9a-f]{64}|[0-9a-f]{40}|[0-9a-f]{32})(?![\w])/giu, (m, _g, before) => !/(?:\/commit\/|sha(?:1|256|512)-)$/u.test(before));

/** Owner/repo slugs in git remotes and forge URLs. */
const REPO_PATTERN = /(?:git@[\w.-]+:|https?:\/\/(?:www\.)?(?:github|gitlab|gitee|codeberg|bitbucket)\.(?:com|org)\/)([\w.-]+)\/([\w.-]+)/gu;

function parseArgs(argv) {
  const options = { dir: undefined, repo: undefined, publicRepo: undefined, json: false, printAllow: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") options.json = true;
    else if (arg === "--print-allow") options.printAllow = true;
    else if (arg === "--repo" || arg === "--public-repo") {
      const value = argv[i + 1];
      if (value === undefined) return undefined;
      if (arg === "--repo") options.repo = value;
      else options.publicRepo = value;
      i += 1;
    } else if (options.dir === undefined && !arg.startsWith("--")) options.dir = arg;
    else return undefined;
  }
  if (options.dir === undefined || !existsSync(options.dir) || !statSync(options.dir).isDirectory()) return undefined;
  if (options.publicRepo !== undefined && !/^[\w.-]+\/[\w.-]+$/u.test(options.publicRepo)) return undefined;
  return options;
}

function git(repo, args) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "ignore"] });
}

/**
 * Names that identify the people and machines behind a repository, read from its history: author and
 * committer names, email local parts, host-name email domains, reflog identities, and the user names in
 * absolute paths that any commit ever added. Placeholders and bots are dropped.
 */
export function identityWords(repo, publicOwner) {
  const words = new Set();
  const add = (word) => {
    const clean = word.trim().replace(/\.git$/u, "");
    if (clean.length < 2 || NEUTRAL_IDENTITIES.has(clean.toLowerCase())) return;
    if (publicOwner !== undefined && clean.toLowerCase() === publicOwner.toLowerCase()) return;
    if (clean.split(/[-_ ]/u).every((part) => part === "" || NEUTRAL_IDENTITIES.has(part.toLowerCase()))) return;
    words.add(clean);
  };
  const idents = [
    git(repo, ["log", "--all", "--format=%an%x00%ae%x00%cn%x00%ce"]),
    (() => {
      try {
        return git(repo, ["log", "-g", "--all", "--format=%gn%x00%ge"]);
      } catch {
        return "";
      }
    })(),
  ].join("\n");
  for (const field of idents.split(/[\0\n]/u)) {
    if (field === "") continue;
    const at = field.lastIndexOf("@");
    if (at < 0) {
      add(field);
      continue;
    }
    const local = field.slice(0, at).replace(/^\d+\+/u, "");
    const domain = field.slice(at + 1);
    add(local);
    if (/(?:^|\.)(?:local|lan|internal|localdomain)$/iu.test(domain) || !domain.includes(".")) {
      const host = domain.replace(/\.(?:local|lan|internal|localdomain)$/iu, "");
      if (host !== "" && !NEUTRAL_IDENTITIES.has(host.toLowerCase())) add(host);
    }
  }
  const patches = git(repo, ["log", "--all", "-p", "--no-color", "--format="]);
  for (const match of patches.matchAll(/(?:\/mnt\/c\/Users\/|\/Users\/|\/home\/|[A-Za-z]:\\{1,2}Users\\{1,2})([^\s/\\"'`<>),;:$*{}[\]]+)/gu)) {
    const user = match[1] ?? "";
    if (/^[\p{L}\p{N}._-]+$/u.test(user) && !PLACEHOLDER_USERS.has(user.toLowerCase())) add(user);
  }
  return [...words].sort();
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** Long words match as tokens; two-letter handles only where a name goes (email, path segment, "user x"). */
function identityPattern(words) {
  if (words.length === 0) return undefined;
  const long = words.filter((w) => w.length >= 3).map(escapeRegExp);
  const short = words.filter((w) => w.length < 3).map(escapeRegExp);
  const parts = [];
  if (long.length > 0) parts.push(`(?<![\\p{L}\\p{N}])(?:${long.join("|")})(?![\\p{L}\\p{N}])`);
  if (short.length > 0) {
    const s = short.join("|");
    parts.push(`(?<![\\p{L}\\p{N}.+-])(?:${s})(?=@)`, `(?<=[/\\\\~])(?:${s})(?![\\p{L}\\p{N}])`, `(?<=\\b(?:user|author|by|用户)[\\s:=：]{1,3})(?:${s})(?![\\p{L}\\p{N}])`);
  }
  return new RegExp(parts.join("|"), "giu");
}

/** Path prefixes the export drops, read from public-exclude.txt, as patterns for references. */
export function excludedRefPattern(excludeText) {
  const alternatives = [];
  for (const raw of excludeText.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.endsWith("/*")) {
      // A directory of which only some children ship: docs/screenshots/* keeps readme.
      alternatives.push(`${escapeRegExp(line.slice(0, -1))}(?!readme(?![\\w.-]))[\\w.-]+`);
    } else if (line.endsWith("/")) alternatives.push(`${escapeRegExp(line)}`);
    // Single files (AGENTS.md) are swapped for a public version, so links to them stay valid.
  }
  return alternatives.length === 0 ? undefined : new RegExp(`(?<![\\w.-])(?:${alternatives.join("|")})`, "gu");
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

export function allowKey(ruleName, path, match) {
  return sha256(`${ruleName}\0${path}\0${match}`);
}

/** Lines are `<sha256> <rule> <path|*>` or `# comment`; anything else stops the scan. */
function readAllowList(root) {
  const file = join(root, "scripts/public-scan-allow.txt");
  const allowed = new Set();
  const comments = [];
  if (!existsSync(file)) return { allowed, comments };
  readFileSync(file, "utf8").split("\n").forEach((line, index) => {
    if (line.trim() === "") return;
    if (line.startsWith("#")) {
      comments.push({ line: index + 1, text: line });
      return;
    }
    const parts = /^([0-9a-f]{64}) ([a-z0-9-]+) (\S+)$/u.exec(line);
    if (parts === null || !(parts[2] in LABELS)) throw new Error(`scripts/public-scan-allow.txt:${index + 1}: 格式应为 <sha256> <规则> <路径>`);
    allowed.add(`${parts[1]} ${parts[3]}`);
  });
  return { allowed, comments };
}

function readReviewedImages(root) {
  const file = join(root, "scripts/public-images-reviewed.txt");
  const reviewed = new Set();
  const comments = [];
  if (!existsSync(file)) return { reviewed, comments };
  readFileSync(file, "utf8").split("\n").forEach((line, index) => {
    if (line.trim() === "") return;
    if (line.startsWith("#")) {
      comments.push({ line: index + 1, text: line });
      return;
    }
    const parts = /^([0-9a-f]{64}) {2}(\S+)$/u.exec(line);
    if (parts === null) throw new Error(`scripts/public-images-reviewed.txt:${index + 1}: 格式应为 <sha256>  <路径>（shasum -a 256 的输出）`);
    reviewed.add(parts[1]);
  });
  return { reviewed, comments };
}

/** Internal project and tool names that deserve a look before they go public; the list itself never ships. */
function readInternalWords(repo) {
  const file = repo === undefined ? undefined : join(repo, "scripts/public-scan-private.txt");
  if (file === undefined || !existsSync(file)) return undefined;
  const words = readFileSync(file, "utf8").split("\n").map((w) => w.trim()).filter((w) => w !== "" && !w.startsWith("#"));
  return words.length === 0 ? undefined : new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.map(escapeRegExp).join("|")})(?![\\p{L}\\p{N}])`, "giu");
}

function listFiles(root) {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(relative(root, full).split(sep).join("/"));
    }
  };
  walk(root);
  return files.sort();
}

function isBinary(buffer) {
  return buffer.subarray(0, 8000).includes(0);
}

// ───────── image metadata ─────────

function tiffEntries(tiff, offset, little) {
  const u16 = (at) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const u32 = (at) => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  if (offset + 2 > tiff.length) return [];
  const count = u16(offset);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    const at = offset + 2 + i * 12;
    if (at + 12 > tiff.length) break;
    entries.push({ tag: u16(at), type: u16(at + 2), count: u32(at + 4), value: u32(at + 8), at: at + 8 });
  }
  return entries;
}

/** GPS and serial-number tags in an Exif (TIFF) block, plus its ASCII strings for the text rules. */
export function exifFacts(tiff) {
  const facts = { gps: false, serials: [] };
  if (tiff.length < 8) return facts;
  const little = tiff.toString("latin1", 0, 2) === "II";
  const u32 = (at) => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  const ascii = (entry) => {
    const start = entry.count <= 4 ? entry.at : entry.value;
    return tiff.toString("latin1", start, Math.min(tiff.length, start + entry.count)).replace(/\0+$/u, "");
  };
  const ifd0 = tiffEntries(tiff, u32(4), little);
  const exifPointer = ifd0.find((e) => e.tag === 0x8769);
  const exif = exifPointer === undefined ? [] : tiffEntries(tiff, exifPointer.value, little);
  const gpsPointer = ifd0.find((e) => e.tag === 0x8825);
  if (gpsPointer !== undefined && tiffEntries(tiff, gpsPointer.value, little).length > 0) facts.gps = true;
  for (const entry of [...ifd0, ...exif]) {
    if ([0xa431, 0xa435, 0xc62f].includes(entry.tag) && entry.type === 2) facts.serials.push(ascii(entry));
  }
  return facts;
}

/** Metadata blocks of a JPEG, PNG or WebP file (never pixel data): Exif blobs and text. */
export function imageMetadata(buffer) {
  const exif = [];
  const text = [];
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let at = 2;
    while (at + 4 <= buffer.length && buffer[at] === 0xff) {
      const marker = buffer[at + 1];
      if (marker === 0xda || marker === 0xd9) break;
      const length = buffer.readUInt16BE(at + 2);
      const body = buffer.subarray(at + 4, at + 2 + length);
      if (marker === 0xe1 && body.toString("latin1", 0, 6) === "Exif\0\0") exif.push(body.subarray(6));
      else if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) text.push(body.toString("latin1"));
      at += 2 + length;
    }
  } else if (buffer.toString("latin1", 1, 4) === "PNG") {
    let at = 8;
    while (at + 8 <= buffer.length) {
      const length = buffer.readUInt32BE(at);
      const type = buffer.toString("latin1", at + 4, at + 8);
      const body = buffer.subarray(at + 8, at + 8 + length);
      if (type === "tEXt") text.push(body.toString("latin1"));
      else if (type === "zTXt" || type === "iTXt") {
        const nul = body.indexOf(0);
        if (type === "zTXt") text.push(safeInflate(body.subarray(nul + 2)));
        else {
          const compressed = body[nul + 1] === 1;
          let rest = body.subarray(nul + 3);
          rest = rest.subarray(rest.indexOf(0) + 1);
          rest = rest.subarray(rest.indexOf(0) + 1);
          text.push(compressed ? safeInflate(rest) : rest.toString("utf8"));
        }
      } else if (type === "eXIf") exif.push(body);
      if (type === "IEND") break;
      at += 12 + length;
    }
  } else if (buffer.toString("latin1", 0, 4) === "RIFF" && buffer.toString("latin1", 8, 12) === "WEBP") {
    let at = 12;
    while (at + 8 <= buffer.length) {
      const type = buffer.toString("latin1", at, at + 4);
      const length = buffer.readUInt32LE(at + 4);
      const body = buffer.subarray(at + 8, at + 8 + length);
      if (type === "EXIF") exif.push(body.toString("latin1", 0, 6) === "Exif\0\0" ? body.subarray(6) : body);
      else if (type === "XMP ") text.push(body.toString("utf8"));
      at += 8 + length + (length % 2);
    }
  }
  for (const blob of exif) text.push(printableRuns(blob));
  return { exif, text: text.join("\n") };
}

function safeInflate(data) {
  try {
    return inflateSync(data).toString("utf8");
  } catch {
    return "";
  }
}

function printableRuns(buffer, min = 6) {
  return (buffer.toString("latin1").match(new RegExp(`[\\x20-\\x7e]{${min},}`, "gu")) ?? []).join("\n");
}

const IMAGE_EXTENSIONS = /\.(?:jpe?g|png|webp)$/iu;
// Rules that make sense on strings pulled out of a binary; numbers there are mostly noise.
const BINARY_RULES = new Set(["email", "email-local", "path-home", "path-windows", "path-macos", "host-local", "host-machine", "tunnel", "private-key"]);

// ───────── scan ─────────

export function scanTree(root, options = {}) {
  const findings = [];
  const warnings = [];
  const { allowed, comments } = readAllowList(root);
  const { reviewed, comments: reviewComments } = readReviewedImages(root);
  const excludePath = join(root, "scripts/public-exclude.txt");
  const excludedRefs = existsSync(excludePath) ? excludedRefPattern(readFileSync(excludePath, "utf8")) : undefined;
  const publicOwner = options.publicRepo?.split("/")[0];
  const identity = identityPattern(options.repo === undefined ? [] : identityWords(options.repo, publicOwner));
  const internal = readInternalWords(options.repo);

  const report = (path, line, ruleName, match) => {
    const entry = { file: path, line, rule: ruleName, label: LABELS[ruleName], match };
    if (WARNING_RULES.has(ruleName)) {
      warnings.push(entry);
      return;
    }
    const key = allowKey(ruleName, path, match);
    if (allowed.has(`${key} ${path}`) || allowed.has(`${allowKey(ruleName, "*", match)} *`)) return;
    findings.push(entry);
  };

  const scanText = (path, text, only, fixedLine) => {
    text.split("\n").forEach((line, index) => {
      const lineNumber = fixedLine ?? index + 1;
      for (const { name, pattern, accept } of TEXT_RULES) {
        if (only !== undefined && !only.has(name)) continue;
        pattern.lastIndex = 0;
        for (const m of line.matchAll(pattern)) {
          if (accept(m[0], m.slice(1), line.slice(0, m.index))) report(path, lineNumber, name, m[0]);
        }
      }
      if (only === undefined || only.has("repo")) {
        for (const m of line.matchAll(REPO_PATTERN)) {
          const owner = m[1] ?? "";
          const name = (m[2] ?? "").replace(/\.git$/u, "");
          if (GITHUB_PAGES.has(owner.toLowerCase())) continue;
          if (options.publicRepo !== undefined && `${owner}/${name}`.toLowerCase() === options.publicRepo.toLowerCase()) continue;
          report(path, lineNumber, "repo", `${owner}/${name}`);
        }
      }
      if (identity !== undefined) for (const m of line.matchAll(identity)) report(path, lineNumber, "identity", m[0]);
      if (excludedRefs !== undefined && (only === undefined || only.has("excluded-ref")) && !SELF_DESCRIBING.has(path)) {
        for (const m of line.matchAll(excludedRefs)) report(path, lineNumber, "excluded-ref", m[0]);
      }
      if (internal !== undefined) for (const m of line.matchAll(internal)) report(path, lineNumber, "internal-word", m[0]);
    });
  };

  for (const path of listFiles(root)) {
    // File and directory names are scanned like text: a name can carry a person or a host too.
    scanText(path, path, new Set(["email", "email-local", "host-local", "host-machine", "phone", "social", "tunnel", "ipv4", "ipv6"]), 0);

    const buffer = readFileSync(join(root, path));
    if (CONFIG_FILES.has(path)) {
      // Only hashes and comments live there; the parsers above reject anything else.
      const notes = path.endsWith("allow.txt") ? comments : reviewComments;
      for (const note of notes) scanText(path, `${"\n".repeat(note.line - 1)}${note.text}`);
      continue;
    }
    if (!isBinary(buffer)) {
      scanText(path, buffer.toString("utf8"));
      continue;
    }
    if (IMAGE_EXTENSIONS.test(path)) {
      const meta = imageMetadata(buffer);
      for (const blob of meta.exif) {
        const facts = exifFacts(blob);
        if (facts.gps) report(path, 0, "image-gps", "GPSInfo");
        for (const serial of facts.serials) report(path, 0, "image-serial", serial);
      }
      scanText(path, meta.text, BINARY_RULES, 0);
      if (!reviewed.has(sha256Buffer(buffer))) report(path, 0, "image-unreviewed", sha256Buffer(buffer));
    } else {
      scanText(path, printableRuns(buffer), BINARY_RULES, 0);
    }
  }
  return { findings: dedupe(findings), warnings: dedupe(warnings) };
}

// Files that describe the export itself and must name the paths it drops.
const SELF_DESCRIBING = new Set(["scripts/public-exclude.txt", "scripts/export-public.sh", "scripts/check-public-export.mjs"]);

function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function dedupe(entries) {
  const seen = new Set();
  return entries.filter((entry) => {
    const key = `${entry.file}:${entry.line}:${entry.rule}:${entry.match}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function format(entry) {
  const where = `${entry.file}:${entry.line}:${entry.label}`;
  return entry.rule === "excluded-ref" || entry.rule === "private-key" ? `${where}：${entry.match.slice(0, 80)}` : `${where}：${entry.match}`;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options === undefined) {
    process.stderr.write("用法：scan-public.mjs <目录> [--repo <仓库>] [--public-repo owner/name] [--json] [--print-allow]\n");
    process.exit(64);
  }
  let result;
  try {
    result = scanTree(options.dir, options);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(64);
  }
  const { findings, warnings } = result;
  if (options.printAllow) {
    for (const entry of findings) {
      process.stderr.write(`${format(entry)}\n`);
      process.stdout.write(`${allowKey(entry.rule, entry.file, entry.match)} ${entry.rule} ${entry.file}\n`);
    }
    for (const entry of warnings.filter((w) => w.rule === "image-unreviewed")) {
      process.stderr.write(`${format(entry)}\n`);
    }
  } else if (options.json) {
    process.stdout.write(`${JSON.stringify({ findings, warnings }, null, 2)}\n`);
  } else {
    if (findings.length > 0) {
      process.stdout.write("扫描命中：\n");
      for (const entry of findings) process.stdout.write(`${format(entry)}\n`);
    } else {
      process.stdout.write("扫描命中：0 条\n");
    }
    if (warnings.length > 0) {
      process.stdout.write(`需要人看一眼（${warnings.length} 条，不算失败）：\n`);
      for (const entry of warnings) process.stdout.write(`${format(entry)}\n`);
    }
  }
  process.exit(findings.length > 0 ? 1 : warnings.length > 0 ? 2 : 0);
}

// Compare real paths: run through a symlink (macOS /tmp is /private/tmp) the two differ and the check would
// silently not run.
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) main();
