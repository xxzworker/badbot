import React from "react";
import { Download, FileText } from "lucide-react";
import { cx } from "../ui/index.js";

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export interface FileCardProps {
  name: string;
  size?: number | undefined;
  href?: string | undefined;
  download?: string | undefined;
  onActivate?: (() => void) | undefined;
  className?: string | undefined;
  ariaLabel?: string | undefined;
}

/** The single file tile used by both message attachments and tool deliverables. */
export const FileCard: React.FC<FileCardProps> = ({
  name,
  size,
  href,
  download,
  onActivate,
  className,
  ariaLabel,
}) => {
  const isPreviewable = onActivate !== undefined;
  const actionLabel = isPreviewable ? "查看" : href !== undefined ? "下载" : "查看";

  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>): void => {
    if (event.target !== event.currentTarget) return;
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    if (onActivate) onActivate();
    else if (event.currentTarget instanceof HTMLAnchorElement) event.currentTarget.click();
  };

  const content = (
    <>
      <FileText size={18} aria-hidden="true" className="file-card-icon" />
      <span className="file-card-circle" aria-hidden="true">
        {isPreviewable ? <FileText size={22} /> : <Download size={22} />}
      </span>
      <span className="file-card-text">
        <span className="file-card-name" title={name}>{name}</span>
        <span className="file-card-sub">
          {size !== undefined && <span className="file-card-size">{formatFileSize(size)}</span>}
          <span className="file-card-action">{actionLabel}</span>
        </span>
      </span>
      {href !== undefined && isPreviewable ? (
        <a
          href={href}
          download={download ?? name}
          className="file-card-download"
          title={`下载 ${name}`}
          aria-label={`下载 ${name}`}
          onClick={(e) => e.stopPropagation()}
        >
          <Download size={16} aria-hidden="true" />
        </a>
      ) : href !== undefined ? (
        <Download size={16} aria-hidden="true" className="file-card-download" />
      ) : null}
    </>
  );

  if (isPreviewable) {
    return (
      <div
        className={cx("file-card", "file-card--previewable", className)}
        role="button"
        tabIndex={0}
        aria-label={ariaLabel ?? `查看 ${name}`}
        onKeyDown={onKeyDown}
        onClick={onActivate}
      >
        {content}
      </div>
    );
  }

  if (href !== undefined) {
    return (
      <a
        className={cx("file-card", className)}
        href={href}
        download={download}
        aria-label={ariaLabel ?? `下载 ${name}`}
        onKeyDown={onKeyDown}
        onClick={onActivate}
      >
        {content}
      </a>
    );
  }

  return (
    <div
      className={cx("file-card", className)}
      role="button"
      tabIndex={0}
      aria-label={ariaLabel ?? `查看文件 ${name}`}
      onClick={onActivate}
      onKeyDown={onKeyDown}
    >
      {content}
    </div>
  );
};
