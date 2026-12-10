import type { Attachment, ModelOption } from "@pibot/protocol";
import type { ChatDependencies } from "./chat.js";
import { isRecord } from "./errors.js";
import { attachmentToImage } from "./http-parse.js";
import type { PromptImage } from "./contracts.js";

export interface ChatMediaHandlers {
  parseAttachments(raw: unknown): Attachment[] | undefined;
  imagesFor(botId: string, attachments: Attachment[] | undefined): PromptImage[] | undefined;
  modelSupportsImages(botId: string): boolean;
}

export function createChatMedia(deps: ChatDependencies): ChatMediaHandlers {
  function parseAttachments(raw: unknown): Attachment[] | undefined {
    if (raw === undefined || !Array.isArray(raw)) return undefined;
    const attachments: Attachment[] = [];
    for (const item of raw.slice(0, 16)) {
      if (!isRecord(item)) continue;
      const kind = item["kind"];
      const url = item["url"];
      if ((kind !== "image" && kind !== "video" && kind !== "file" && kind !== "audio") || typeof url !== "string") continue;
      const attachment: Attachment = { kind, url };
      const name = item["name"];
      const mimeType = item["mimeType"];
      const size = item["size"];
      if (typeof name === "string") attachment.name = name;
      if (typeof mimeType === "string") attachment.mimeType = mimeType;
      if (typeof size === "number" && Number.isFinite(size) && size >= 0) attachment.size = size;
      attachments.push(attachment);
    }
    return attachments;
  }

  function imagesFor(_botId: string, attachments: Attachment[] | undefined): PromptImage[] | undefined {
    if (attachments === undefined || attachments.length === 0) return undefined;
    const images: PromptImage[] = [];
    for (const attachment of attachments) {
      if (attachment.kind !== "image") continue;
      images.push(attachmentToImage(deps.dataDir, attachment));
    }
    return images.length > 0 ? images : undefined;
  }

  function modelSupportsImages(botId: string): boolean {
    const config = deps.botConfig(botId);
    const modelId = config !== undefined && "model" in config ? config.model : deps.defaultModel;
    const option: ModelOption | undefined = deps.listModels().find((model) => model.id === modelId);
    return option?.supportsImages === true;
  }

  return { parseAttachments, imagesFor, modelSupportsImages };
}
