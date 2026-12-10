import { copyFile, mkdir, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, extname, join } from "node:path";
import { isTextMimeType, mediaTypeOf, type Attachment } from "@pibot/protocol";
import { fenceUntrusted } from "./untrusted.js";

export const INLINE_UPLOAD_BYTES = 256 * 1024;

export interface AttachmentPromptOptions {
  dataDir: string;
  cwd: string;
  /** A remote SSH workspace cannot receive a local copy. */
  remoteHost?: boolean;
  /** Whether the model can read workspace files with shell tools. */
  hasShell?: boolean;
}

function mediaNameOf(url: string): string | undefined {
  const raw = url.split("/").pop();
  if (raw === undefined || raw === "") return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function safeUploadName(name: string): string {
  const clean = basename(name).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim();
  return clean === "" || clean === "." || clean === ".." ? "upload" : clean;
}

async function copyUniqueUpload(source: string, dir: string, name: string): Promise<string> {
  const extension = extname(name);
  const stem = extension === "" ? name : name.slice(0, -extension.length);
  for (let index = 0; ; index += 1) {
    const displayName = index === 0 ? name : `${stem}-${String(index)}${extension}`;
    const path = join(dir, displayName);
    try {
      await copyFile(source, path, constants.COPYFILE_EXCL);
      return displayName;
    } catch (error) {
      if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "EEXIST") throw error;
    }
  }
}

/** Text by the upload table: the type the name maps to, or the one the attachment carries. */
function isTextAttachment(attachment: Attachment): boolean {
  if (attachment.kind !== "file") return false;
  if (isTextMimeType(mediaTypeOf(attachment.name ?? attachment.url).mimeType)) return true;
  return attachment.mimeType !== undefined && isTextMimeType(attachment.mimeType);
}

function mediaPath(options: AttachmentPromptOptions, attachment: Attachment): string | undefined {
  const name = mediaNameOf(attachment.url);
  return name === undefined || name.includes("/") || name.includes("\\") ? undefined : join(options.dataDir, "media", name);
}

async function copyToWorkspace(
  options: AttachmentPromptOptions,
  attachment: Attachment,
  source: string,
): Promise<string> {
  const uploadDir = join(options.cwd, "uploads");
  await mkdir(uploadDir, { recursive: true });
  const sourceName = safeUploadName(attachment.name ?? mediaNameOf(attachment.url) ?? "upload");
  return copyUniqueUpload(source, uploadDir, sourceName);
}

/** Build model-only notes for received files, keeping the user bubble unchanged. */
export async function attachmentPromptNotes(
  attachments: readonly Attachment[] | undefined,
  options: AttachmentPromptOptions,
): Promise<string[]> {
  const notes: string[] = [];
  for (const attachment of attachments ?? []) {
    if (attachment.kind !== "file") continue;
    const name = safeUploadName(attachment.name ?? mediaNameOf(attachment.url) ?? "upload");
    const source = mediaPath(options, attachment);
    const remote = options.remoteHost === true;
    let workspaceName: string | undefined;
    if (!remote && source !== undefined) {
      try {
        workspaceName = await copyToWorkspace(options, attachment, source);
      } catch {
        // The note below still lets a shell-capable bot explain that the copy failed.
      }
    }
    const pathNote = workspaceName === undefined ? `[文件：${name}]` : `[文件：uploads/${workspaceName}]`;
    const lines = [pathNote];
    if (remote) lines.push("（文件不在这台机器上）");
    let inlined = false;

    if (isTextAttachment(attachment) && source !== undefined) {
      try {
        const bytes = await readFile(source);
        const decoder = new TextDecoder("utf-8", { fatal: true });
        const decoded = decoder.decode(bytes);
        const clipped = bytes.length > INLINE_UPLOAD_BYTES;
        let body = decoded;
        if (clipped) {
          let chunk = bytes.subarray(0, INLINE_UPLOAD_BYTES);
          for (;;) {
            try {
              body = decoder.decode(chunk);
              break;
            } catch {
              chunk = chunk.subarray(0, chunk.length - 1);
            }
          }
        }
        const suffix = clipped ? `\n（已截断，全文在 ${pathNote.replace(/^\[文件：|\]$/g, "")}）` : "";
        lines.push(`文件名：${name}`, fenceUntrusted(`file:${name}`, `${body}${suffix}`));
        inlined = !clipped;
      } catch {
        lines.push("（文本文件不是合法的 UTF-8，无法读取）");
      }
    }
    // Text that is fully inlined is readable without tools; anything else needs the shell.
    if (!inlined && options.hasShell !== true) lines.push("（这个文件你读不了，如实告诉用户）");
    notes.push(lines.join("\n"));
  }
  return notes;
}
