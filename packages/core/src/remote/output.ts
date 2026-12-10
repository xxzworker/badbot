import { StringDecoder } from "node:string_decoder";

/**
 * Text from a remote command is read by a model, not rendered in a terminal: escape sequences
 * are noise that costs tokens, and control bytes (a `\r` progress bar, a NUL) break the lines.
 */
const ESCAPE_SEQUENCE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[()][0-9A-Za-z]|[=>NOP])/g;
/** Everything below space except tab and newline, plus DEL. */
const CONTROL_CHARACTER = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

export const REDACTED_PRIVATE_KEY = "（已隐藏私钥内容）";

/** PEM private keys, including the OpenSSH `BEGIN OPENSSH PRIVATE KEY` form. */
const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;

/** `tail -f` output and build logs arrive with colour codes and carriage returns; drop both. */
export function cleanRemoteOutput(text: string): string {
  return text.replace(ESCAPE_SEQUENCE, "").replace(/\r\n?/g, "\n").replace(CONTROL_CHARACTER, "");
}

/**
 * Key material must not reach the model or the transcript (`cat ~/.ssh/id_rsa`, a deploy script
 * that prints a key). The rest of the output is left alone: masking every token-like word would
 * also hide the ids a log is read for.
 */
export function redactSecrets(text: string): string {
  return text.replace(PRIVATE_KEY_BLOCK, REDACTED_PRIVATE_KEY);
}

/** Length of a suffix that could become a PEM delimiter in the next chunk. */
function markerTail(text: string, kind: "BEGIN" | "END"): number {
  const prefix = `-----${kind} `;
  const start = text.lastIndexOf(prefix);
  if (start >= 0 && /^[A-Z0-9 ]*-{0,4}$/.test(text.slice(start + prefix.length))) return text.length - start;
  for (let length = Math.min(text.length, prefix.length - 1); length > 0; length -= 1) {
    if (text.endsWith(prefix.slice(0, length))) return length;
  }
  return 0;
}

/** Redact before streaming or persistence, retaining only an unfinished delimiter, never a key. */
export class SecretOutputRedactor {
  private readonly decoder = new StringDecoder("utf8");
  private pending = "";
  private hiding = false;
  private ended = false;

  write(chunk: Buffer): string {
    return this.ended ? "" : this.consume(this.decoder.write(chunk));
  }

  end(): string {
    if (this.ended) return "";
    const output = this.consume(this.decoder.end()) + (this.hiding ? "" : this.pending);
    this.pending = "";
    this.ended = true;
    return output;
  }

  private consume(text: string): string {
    this.pending += text;
    let output = "";
    while (true) {
      const kind = this.hiding ? "END" : "BEGIN";
      const marker = new RegExp(`-----${kind} [A-Z0-9 ]*PRIVATE KEY-----`).exec(this.pending);
      if (marker !== null) {
        if (!this.hiding) output += this.pending.slice(0, marker.index) + REDACTED_PRIVATE_KEY;
        this.pending = this.pending.slice(marker.index + marker[0].length);
        this.hiding = !this.hiding;
        continue;
      }
      const keep = markerTail(this.pending, kind);
      const split = this.pending.length - keep;
      if (!this.hiding) output += this.pending.slice(0, split);
      this.pending = this.pending.slice(split);
      return output;
    }
  }
}
