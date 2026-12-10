/**
 * The approval gate deliberately uses a small, conservative shell normalizer rather than a
 * shell parser. It recognizes the common wrappers and option spellings that otherwise make
 * dangerous-command entries surprisingly easy to bypass.
 */

const COMMAND_SEPARATORS = /&&|\|\||[;|\n]|\$\(|`/g;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)$/;
const WRAPPERS = new Set(["env", "nice", "nohup", "time", "command", "exec", "xargs"]);

function shellWords(segment: string): string[] {
  const words: string[] = [];
  let word = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  const push = (): void => {
    if (word !== "") words.push(word);
    word = "";
  };
  for (const char of segment) {
    if (escaped) {
      word += char;
      escaped = false;
    } else if (char === "\\" && quote !== "'") {
      escaped = true;
    } else if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else word += char;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (/\s/.test(char)) {
      push();
    } else {
      word += char;
    }
  }
  if (escaped) word += "\\";
  push();
  return words;
}

function isAssignment(word: string): boolean {
  return ASSIGNMENT.test(word);
}

function skipWrapperArguments(wrapper: string, words: string[]): string[] {
  let index = 0;
  while (index < words.length) {
    const word = words[index];
    if (word === undefined) break;
    if (word === "--") {
      index += 1;
      break;
    }
    if (isAssignment(word)) {
      index += 1;
      continue;
    }
    if (!word.startsWith("-")) break;
    if (wrapper === "env" && (word === "-u" || word === "--unset" || word === "-C")) {
      index += 2;
    } else if (wrapper === "nice" && (word === "-n" || word === "--adjustment")) {
      index += 2;
    } else if (
      wrapper === "xargs" &&
      (word === "-a" ||
        word === "-d" ||
        word === "-E" ||
        word === "-I" ||
        word === "-L" ||
        word === "-n" ||
        word === "-P" ||
        word === "--max-args" ||
        word === "--max-procs" ||
        word === "--replace" ||
        word === "--eof" ||
        word === "--delimiter")
    ) {
      index += 2;
    } else {
      index += 1;
    }
  }
  return words.slice(index);
}

function stripWrappers(words: string[]): string[] {
  let remaining = words;
  while (remaining.length > 0) {
    const first = remaining[0];
    if (first === undefined || (!isAssignment(first) && !WRAPPERS.has(first))) break;
    if (isAssignment(first)) {
      remaining = remaining.slice(1);
      continue;
    }
    const wrapper = first;
    remaining = skipWrapperArguments(wrapper, remaining.slice(1));
  }
  return remaining;
}

function normalizeRm(words: string[]): string {
  const args = words.slice(1);
  let recursive = false;
  let force = false;
  const rest: string[] = [];
  for (const arg of args) {
    if (arg === "--recursive") recursive = true;
    else if (arg === "--force") force = true;
    else if (/^-[^-]/.test(arg)) {
      if (arg.slice(1).includes("r") || arg.slice(1).includes("R")) recursive = true;
      if (arg.slice(1).includes("f")) force = true;
      if (!/^-[rRf]+$/.test(arg)) rest.push(arg);
    } else rest.push(arg);
  }
  return recursive && force ? ["rm", "-rf", ...rest].join(" ") : words.join(" ");
}

function normalizeGit(words: string[]): string {
  const result = ["git"];
  let index = 1;
  while (index < words.length) {
    const word = words[index];
    if (word === undefined) break;
    if (word === "-C" || word === "-c") {
      index += 2;
      continue;
    }
    if (
      word === "--no-pager" ||
      word === "-P" ||
      word === "--bare" ||
      word.startsWith("--git-dir=") ||
      word.startsWith("--work-tree=")
    ) {
      index += 1;
      continue;
    }
    result.push(...words.slice(index));
    break;
  }
  return result.join(" ");
}

function normalizeSegment(segment: string): string {
  const words = stripWrappers(shellWords(segment.trim()));
  const command = words[0];
  if (command === undefined) return "";
  // `/bin/rm -fr` and `/usr/bin/git -C x push` are the same commands.
  const name = command.slice(command.lastIndexOf("/") + 1);
  if (name === "rm") return normalizeRm(words);
  if (name === "git") return normalizeGit(words);
  return words.join(" ");
}

/** Returns the original, whitespace-collapsed, and conservatively normalized command forms. */
export function commandForms(command: string): string[] {
  const collapsed = command.replace(/\s+/g, " ").trim();
  const normalizedSegments = command
    .split(COMMAND_SEPARATORS)
    .map(normalizeSegment)
    .filter((segment) => segment !== "");
  return [command, collapsed, ...normalizedSegments];
}
