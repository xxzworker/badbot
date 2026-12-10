import React, { useEffect, useState } from "react";
import type { Attachment, ToolCallView } from "@pibot/protocol";
import { Image as ImageIcon, Sparkles } from "lucide-react";
import { formatElapsed } from "../utils/activityProgress.js";
import { formatToolStatus } from "../utils/format.js";
import { thumbnailUrl } from "../utils/thumbnail.js";
import { Badge } from "../ui/index.js";

interface ToolCardProps {
  tool: ToolCallView;
  /** the pictures this card shows (see cardImagesOf) */
  attachments?: Attachment[] | undefined;
  onOpenLightbox?: ((url: string, urls?: string[], attachments?: Attachment[]) => void) | undefined;
}

/**
 * The pictures each finished generate_image card of a message shows. A picture names the call that
 * made it; older messages do not, so there the first card shows them all.
 */
export function cardImagesOf(tools: readonly ToolCallView[], attachments: readonly Attachment[] | undefined): Map<string, Attachment[]> {
  const images = (attachments ?? []).filter((attachment) => attachment.kind === "image");
  const done = tools.filter((tool) => tool.name === "generate_image" && tool.status === "ok");
  const byCard = new Map<string, Attachment[]>();
  if (images.some((image) => image.generated !== undefined)) {
    for (const tool of done) byCard.set(tool.id, images.filter((image) => image.generated?.toolCallId === tool.id));
  } else if (done[0] !== undefined && images.length > 0) {
    byCard.set(done[0].id, images);
  }
  return byCard;
}

/** A running generate_image holds the place of the pictures it asked for, in their shape, and counts the wait. */
const PendingPictures: React.FC<{ tool: ToolCallView; caption: string }> = ({ tool, caption }) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const { count, aspect } = tool.pictures ?? { count: 1, aspect: "1:1" };
  return (
    <figure className="tool-image-card is-pending">
      <div className={count > 1 ? "tool-image-card-grid" : "tool-image-card-img"}>
        {Array.from({ length: count }, (_, index) => (
          <span key={index} className="tool-image-placeholder" style={{ aspectRatio: aspect.replace(":", " / ") }} />
        ))}
        <span className="tool-image-pending-label" role="status">
          生成中 · {formatElapsed((now - tool.startedAt) / 1000)}
        </span>
      </div>
      {caption && <figcaption>{caption}</figcaption>}
    </figure>
  );
};

export const ToolCard: React.FC<ToolCardProps> = ({
  tool,
  attachments,
  onOpenLightbox,
}) => {
  const isImageTool = tool.name === "generate_image";
  const imageAttachments = attachments?.filter((a) => a.kind === "image") ?? [];
  const imageAttachment = imageAttachments[0];
  const imageUrls = imageAttachments.map((attachment) => attachment.url);

  const statusTone =
    tool.status === "ok"
      ? "success"
      : tool.status === "error"
      ? "danger"
      : tool.status === "cancelled"
      ? "neutral"
      : "warning";

  const caption = tool.summary.replace(/^生图：/, "");
  if (isImageTool && tool.status === "running") return <PendingPictures tool={tool} caption={caption} />;

  // A finished picture is the message itself, as a photo is in Telegram: the image, the prompt
  // as a caption, no tool name or status badge.
  if (isImageTool && imageAttachment && tool.status === "ok") {
    return (
      <figure className="tool-image-card">
        <div className={imageAttachments.length > 1 ? "tool-image-card-grid" : "tool-image-card-img"}>
          {imageAttachments.map((attachment, index) => (
            <button
              key={`${attachment.url}-${index}`}
              type="button"
              className="tool-image-card-item"
              onClick={(e) => {
                e.stopPropagation();
                onOpenLightbox?.(attachment.url, imageUrls, imageAttachments);
              }}
              aria-label={`查看第 ${index + 1} 张图片，共 ${imageAttachments.length} 张`}
            >
              <img src={thumbnailUrl(attachment.url)} alt={attachment.name ?? caption} loading="lazy" decoding="async" />
            </button>
          ))}
        </div>
        {caption && <figcaption>{caption}</figcaption>}
      </figure>
    );
  }

  return (
    <div className="tool-card">
      <div className="tool-card-tile">
        {isImageTool ? (
          <ImageIcon size={16} className="tool-card-icon image" aria-hidden="true" />
        ) : (
          <Sparkles size={16} className="tool-card-icon default" aria-hidden="true" />
        )}
      </div>

      <div className="tool-card-content">
        <div className="tool-card-header-row">
          <span className="tool-card-summary">{tool.summary}</span>
          <Badge tone={statusTone}>{formatToolStatus(tool.status)}</Badge>
        </div>

        {tool.output && <div className="tool-card-detail">{tool.output}</div>}

        {isImageTool && imageAttachment && (
          <div
            className="tool-card-thumbnail"
            onClick={(e) => {
              e.stopPropagation();
              onOpenLightbox?.(imageAttachment.url, imageUrls, imageAttachments);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                e.stopPropagation();
                onOpenLightbox?.(imageAttachment.url, imageUrls, imageAttachments);
              }
            }}
            title="点击放大查看图片"
            role="button"
            tabIndex={0}
            aria-label="查看图片"
          >
            <img src={thumbnailUrl(imageAttachment.url)} alt={imageAttachment.name ?? "生成图片"} loading="lazy" decoding="async" />
          </div>
        )}
      </div>
    </div>
  );
};
