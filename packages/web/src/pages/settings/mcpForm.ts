import type { McpServerInput, McpServerView } from "@pibot/protocol";

type ServerType = "local" | "remote";
type EnvRow = { key: string; value: string };

export interface McpFormState {
  originalName: string | null;
  name: string;
  type: ServerType;
  command: string;
  url: string;
  env: EnvRow[];
  /** The keys the server already stores; a row gone from `env` is a key the owner removed. */
  storedEnvKeys: string[];
  enabled: boolean;
  trusted: boolean;
}

function quoteCommandPart(part: string): string {
  return part === "" || /[\s'"\\]/.test(part) ? `'${part.replaceAll("'", "'\\''")}'` : part;
}

export function formFromServer(server: McpServerView): McpFormState {
  return {
    originalName: server.name,
    name: server.name,
    type: server.url ? "remote" : "local",
    command: [server.command, ...server.args]
      .filter((part): part is string => part !== null && part !== undefined)
      .map(quoteCommandPart)
      .join(" "),
    url: server.url ?? "",
    // Values never leave the server: a blank row keeps what is stored.
    env: server.envKeys.map((key) => ({ key, value: "" })),
    storedEnvKeys: [...server.envKeys],
    enabled: server.enabled,
    trusted: server.trusted,
  };
}

export function emptyForm(): McpFormState {
  return {
    originalName: null,
    name: "",
    type: "local",
    command: "",
    url: "",
    env: [{ key: "", value: "" }],
    storedEnvKeys: [],
    enabled: true,
    trusted: false,
  };
}

function splitCommand(value: string): { command: string; args: string[] } {
  const parts: string[] = [];
  let current = "";
  let started = false;
  let quote: '"' | "'" | null = null;
  const characters = [...value.trim()];
  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index]!;
    const next = characters[index + 1];
    if (character === "\\" && quote !== "'" && next !== undefined &&
      (next === "\\" || next === '"' || (quote === null && (next === "'" || /\s/.test(next))))) {
      current += next;
      started = true;
      index += 1;
      continue;
    }
    if (quote !== null) {
      if (character === quote) quote = null;
      else current += character;
    } else if (character === '"' || character === "'") {
      quote = character;
      started = true;
    } else if (/\s/.test(character)) {
      if (started) {
        parts.push(current);
        current = "";
        started = false;
      }
    } else {
      current += character;
      started = true;
    }
  }
  if (started) parts.push(current);
  const [command = "", ...args] = parts;
  return { command, args };
}

/**
 * Only what the owner typed goes out: a blank value is not sent, so the stored one stays, and a
 * removed row is named in `removeEnv`. The whitelist is not on the form, so it is never sent here.
 */
export function toInput(form: McpFormState): McpServerInput {
  const input: McpServerInput = {
    name: form.name.trim(),
    enabled: form.enabled,
    trusted: form.trusted,
  };
  if (form.type === "remote") {
    input.url = form.url.trim();
  } else {
    const parsed = splitCommand(form.command);
    input.command = parsed.command;
    input.args = parsed.args;
  }
  const rows = form.env.map((row) => ({ key: row.key.trim(), value: row.value }));
  const env = Object.fromEntries(
    rows.filter((row) => row.key !== "" && row.value !== "").map((row) => [row.key, row.value]),
  );
  if (Object.keys(env).length > 0) input.env = env;
  const kept = new Set(rows.map((row) => row.key));
  const removed = form.storedEnvKeys.filter((key) => !kept.has(key));
  if (removed.length > 0) input.removeEnv = removed;
  return input;
}

/** The on/off switch: the server as it is, with only `enabled` changed. */
export function switchInput(server: McpServerView, enabled: boolean): McpServerInput {
  return {
    ...toInput(formFromServer(server)),
    enabled,
    ...(server.toolFilter === null || server.toolFilter === undefined ? {} : { tools: [...server.toolFilter] }),
  };
}
