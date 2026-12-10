/**
 * attach_file — put a finished workspace file on the assistant message so the user can open it
 * from chat (web player/download card, Telegram sendVideo/sendDocument).
 * Idea (rewrite): OpenMausBot attach_file, CowAgent send, picoclaw send_file.
 */
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { API_BASE, MAX_ATTACH_FILE_BYTES, mediaTypeOf, type Attachment } from "@pibot/protocol";
import { Type } from "typebox";
import { textToolResult } from "./result.js";

export const ATTACH_FILE_TOOL_NAME = "attach_file";

export interface AttachFileDeps {
  /** workspace root; only files inside it can be attached */
  cwd: string;
  /** directory served at mediaUrl() */
  mediaDir: string;
  mediaUrl: (fileName: string) => string;
  maxBytes?: number;
  newId?: () => string;
}

export interface StoreWorkspaceFileOptions {
  /** name shown to the user, default: the file's own basename */
  name?: string;
  /** reject every other kind before copying anything */
  onlyKind?: Attachment["kind"];
}

const schema = Type.Object({
  path: Type.String({ description: "工作区内的文件路径，相对或绝对" }),
  name: Type.Optional(Type.String({ description: "给用户看的文件名，默认用原文件名" })),
});

export function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  // "..notes" is a file name, only ".." and "../x" leave the directory.
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export interface StoredWorkspaceFile {
  attachment: Attachment;
  name: string;
  size: number;
}

/**
 * Validate a path inside the workspace, copy it into the media directory and describe it as an
 * Attachment. Shared by attach_file and message_room so both accept exactly the same files.
 */
export async function storeWorkspaceFile(
  deps: AttachFileDeps,
  path: string,
  options: StoreWorkspaceFileOptions = {},
): Promise<StoredWorkspaceFile> {
  const maxBytes = deps.maxBytes ?? MAX_ATTACH_FILE_BYTES;
  const newId = deps.newId ?? randomUUID;
  const workspace = await realpath(deps.cwd);
  let source: string;
  try {
    source = await realpath(resolve(deps.cwd, path));
  } catch {
    throw new Error(`找不到文件：${path}；先用 bash 的 ls 看看工作区里到底叫什么`);
  }
  if (!isInside(workspace, source)) {
    throw new Error(`只能附上工作区内的文件（${deps.cwd}），请先把文件复制进工作区。`);
  }
  const info = await stat(source);
  if (!info.isFile()) throw new Error(`不是文件：${path}；目录不能附上，先把要发的文件生成好`);
  if (info.size > maxBytes) {
    throw new Error(`文件太大（${formatSize(info.size)}），上限 ${formatSize(maxBytes)}。`);
  }
  const { kind, mimeType } = mediaTypeOf(basename(source));
  if (options.onlyKind !== undefined && kind !== options.onlyKind) {
    throw new Error(options.onlyKind === "image" ? `不是图片：${path}` : `不支持这种文件：${path}`);
  }
  const requested = options.name?.trim();
  const name = requested !== undefined && requested !== "" ? basename(requested) : basename(source);
  const fileName = `${newId()}${safeExtension(source)}`;
  await mkdir(deps.mediaDir, { recursive: true });
  await copyFile(source, join(deps.mediaDir, fileName));
  return {
    attachment: { kind, url: deps.mediaUrl(fileName), name, mimeType, size: info.size },
    name,
    size: info.size,
  };
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Media file names are `<uuid><ext>`; keep only a short, plain extension. */
function safeExtension(fileName: string): string {
  const ext = extname(fileName).toLowerCase();
  return /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : "";
}

const MEDIA_URL = new RegExp(`${API_BASE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/media/([^/?#]+)(?:[?#].*)?$`);

/** File name inside the media directory for a chat media URL; undefined for anything else. */
export function mediaFileNameOf(rawUrl: string): string | undefined {
  const captured = MEDIA_URL.exec(rawUrl)?.[1];
  if (captured === undefined) return undefined;
  const fileName = basename(captured);
  if (fileName === "" || fileName === "." || fileName === ".." || fileName !== captured) return undefined;
  return fileName;
}

/** Turn an existing chat media URL into an attachment without copying the file again. */
export async function existingMediaAttachment(
  deps: Pick<AttachFileDeps, "mediaDir" | "mediaUrl" | "maxBytes">,
  rawUrl: string,
): Promise<Attachment | undefined> {
  const fileName = mediaFileNameOf(rawUrl);
  if (fileName === undefined) return undefined;
  const maxBytes = deps.maxBytes ?? MAX_ATTACH_FILE_BYTES;
  let mediaDir: string;
  let source: string;
  try {
    mediaDir = await realpath(deps.mediaDir);
    source = await realpath(join(deps.mediaDir, fileName));
  } catch {
    throw new Error(`找不到图片：${rawUrl}`);
  }
  if (!isInside(mediaDir, source)) throw new Error(`找不到图片：${rawUrl}`);
  const info = await stat(source);
  if (!info.isFile()) throw new Error(`不是文件：${rawUrl}`);
  if (info.size > maxBytes) {
    throw new Error(`文件太大（${formatSize(info.size)}），上限 ${formatSize(maxBytes)}。`);
  }
  const { kind, mimeType } = mediaTypeOf(fileName);
  return { kind, url: deps.mediaUrl(fileName), name: fileName, mimeType, size: info.size };
}

/** Images a bot sends along with a message (ask_bot, message_room). */
export const MAX_SENT_IMAGES = 4;

export interface ImageRef {
  /** workspace path, or a media URL already in this chat */
  path: string;
  alt?: string | undefined;
}

/**
 * Turn image references into attachments: a media URL from this chat is reused as is, a workspace
 * path is checked and copied. Anything that is not an image is refused before it is copied.
 */
export async function resolveImageAttachments(
  deps: AttachFileDeps,
  refs: readonly ImageRef[],
): Promise<Attachment[]> {
  if (refs.length > MAX_SENT_IMAGES) {
    throw new Error(`一次最多发 ${String(MAX_SENT_IMAGES)} 张图片`);
  }
  const attachments: Attachment[] = [];
  for (const [index, ref] of refs.entries()) {
    const path = ref.path.trim();
    const alt = ref.alt?.trim() ?? "";
    try {
      if (path === "") throw new Error("缺少路径");
      const existing = await existingMediaAttachment(deps, path);
      if (existing !== undefined) {
        if (existing.kind !== "image") throw new Error(`不是图片：${path}`);
        attachments.push(alt === "" ? existing : { ...existing, name: alt });
        continue;
      }
      const stored = await storeWorkspaceFile(deps, path, {
        onlyKind: "image",
        ...(alt === "" ? {} : { name: alt }),
      });
      attachments.push(stored.attachment);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(refs.length === 1 ? reason : `第 ${String(index + 1)} 张图片：${reason}`);
    }
  }
  return attachments;
}

export function createAttachFileTool(deps: AttachFileDeps): ToolDefinition {
  return defineTool({
    name: ATTACH_FILE_TOOL_NAME,
    label: "附上文件",
    description:
      "把工作区里做好的文件（图片、视频、音频、PDF、表格等）附到这条回复上，用户可以直接预览或下载。"
      + "只附文件本身：图片不要用 ![](...) 写进回复，网址也不用它，直接写在文字里。",
    parameters: schema,
    async execute(_toolCallId, params) {
      const stored = await storeWorkspaceFile(deps, params.path, {
        ...(params.name !== undefined ? { name: params.name } : {}),
      });
      return textToolResult(`已附上 ${stored.name}（${formatSize(stored.size)}）`, {
        attachment: stored.attachment,
      });
    },
  }) as unknown as ToolDefinition;
}
