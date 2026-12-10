import React, { useEffect, useState } from "react";
import type { Attachment } from "@pibot/protocol";
import { Image as ImageIcon } from "lucide-react";
import { FileCard } from "./FileCard.js";
import { isPreviewableDocument } from "../utils/documentViewer.js";
import { thumbnailUrl } from "../utils/thumbnail.js";

interface MessageAttachmentsProps {
  attachments: Attachment[];
  onOpenLightbox: (url: string, urls?: string[], attachments?: Attachment[]) => void;
  onOpenDocument?: ((attachment: Attachment) => void) | undefined;
  /** image URLs already rendered by a card in this message */
  hiddenImageUrls?: readonly string[] | undefined;
}

// A desktop has the width to lay several pictures side by side; a phone keeps the folded stack.
const WIDE_QUERY = "(min-width: 601px) and (hover: hover)";

function useWideLayout(): boolean {
  const query = typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(WIDE_QUERY) : null;
  const [wide, setWide] = useState(query?.matches ?? false);
  useEffect(() => {
    if (query === null) return;
    const onChange = () => setWide(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, [query]);
  return wide;
}

/** Assistant-side and user-side attachments: image thumbnails/stacks, inline players, and download cards for files. */
export const MessageAttachments: React.FC<MessageAttachmentsProps> = ({
  attachments,
  onOpenLightbox,
  onOpenDocument,
  hiddenImageUrls,
}) => {
  const hidden = new Set(hiddenImageUrls ?? []);
  const images = attachments.filter((att) => att.kind === "image" && !hidden.has(att.url));
  const others = attachments.filter((att) => att.kind !== "image");
  const [firstImage] = images;
  const wide = useWideLayout();
  if (images.length === 0 && others.length === 0) return null;

  const allImageUrls = images.map((img) => img.url);
  const stackImages = images.slice(0, 4);
  const remainingCount = images.length - 4;

  return (
    <div className="message-attachments">
      {images.length > 1 && wide && (
        <div className="message-attachments-row" style={{ "--row-cols": Math.min(images.length, 4) } as React.CSSProperties}>
          {stackImages.map((att, idx) => (
            <button
              key={`${att.url}-${idx}`}
              type="button"
              className="message-attachments-row-item"
              onClick={() => onOpenLightbox(att.url, allImageUrls, images)}
              aria-label={`查看第 ${idx + 1} 张图片，共 ${images.length} 张`}
            >
              <img src={thumbnailUrl(att.url)} alt={att.name ?? `图片附件 ${idx + 1}`} loading="lazy" decoding="async" />
              {idx === 3 && remainingCount > 0 && (
                <span className="message-attachments-row-more">+{remainingCount}</span>
              )}
            </button>
          ))}
        </div>
      )}

      {images.length > 1 && !wide && firstImage && (
        <button
          type="button"
          className="message-attachments-stack"
          onClick={() => onOpenLightbox(firstImage.url, allImageUrls, images)}
          aria-label={`查看 ${images.length} 张图片`}
        >
          <div
            className="message-attachments-stack-frame"
            style={{
              "--stack-layers": stackImages.length,
            } as React.CSSProperties}
          >
            {stackImages.map((att, idx) => {
              // Front card stays square; each back layer fans down-right with a tiny tilt,
              // matching the phone stack (peeking edges + soft pile shadow).
              const tilt = idx === 0 ? 0 : idx % 2 === 0 ? -1.4 : 1.6;
              return (
              <div
                key={`${att.url}-${idx}`}
                className="message-attachments-stack-card"
                style={{
                  top: `calc(${idx} * var(--stack-step))`,
                  left: `calc(${idx} * var(--stack-step))`,
                  zIndex: 4 - idx,
                  transform: tilt === 0 ? undefined : `rotate(${tilt}deg)`,
                }}
              >
                <img src={thumbnailUrl(att.url)} alt={att.name ?? `图片附件 ${idx + 1}`} loading="lazy" decoding="async" />
                {idx === 0 && remainingCount > 0 && (
                  <span className="message-attachments-stack-badge">
                    +{remainingCount}
                  </span>
                )}
              </div>
              );
            })}
          </div>
          <div className="message-attachments-count-row">
            <ImageIcon size={14} className="message-attachments-count-icon" aria-hidden="true" />
            <span>{images.length} 张图片</span>
          </div>
        </button>
      )}

      {images.length === 1 && firstImage && (
        <div className="message-attachments-grid">
          <div
            className="message-attachment-thumb"
              onClick={() => onOpenLightbox(firstImage.url, allImageUrls, images)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" && event.key !== " ") return;
              event.preventDefault();
              onOpenLightbox(firstImage.url, allImageUrls, images);
            }}
            role="button"
            tabIndex={0}
            aria-label={`查看图片附件 ${firstImage.name ?? ""}`}
          >
            <img
              src={thumbnailUrl(firstImage.url)}
              alt={firstImage.name ?? "图片附件"}
              loading="lazy"
              decoding="async"
            />
          </div>
        </div>
      )}

      {others.map((att, idx) => {
        const name = att.name ?? "附件";
        if (att.kind === "video") {
          return (
            <video
              key={`${att.url}-${idx}`}
              className="message-attachment-video"
              src={att.url}
              controls
              preload="metadata"
              aria-label={`视频：${name}`}
            />
          );
        }
        if (att.kind === "audio") {
          return (
            <audio
              key={`${att.url}-${idx}`}
              className="message-attachment-audio"
              src={att.url}
              controls
              preload="metadata"
              aria-label={`音频：${name}`}
            />
          );
        }
        const previewable = isPreviewableDocument(name, att.mimeType);
        return (
          <FileCard
            key={`${att.url}-${idx}`}
            className="message-attachment-file"
            name={name}
            href={att.url}
            download={name}
            ariaLabel={previewable && onOpenDocument ? `查看 ${name}` : `下载 ${name}`}
            size={att.size}
            onActivate={previewable && onOpenDocument ? () => onOpenDocument(att) : undefined}
          />
        );
      })}
    </div>
  );
};
