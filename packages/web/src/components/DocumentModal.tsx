import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Attachment } from "@pibot/protocol";
import { AlertCircle, Check, Copy, Download, FileText, RefreshCw, X } from "lucide-react";
import { IconButton } from "../ui/Button.js";
import { Spinner } from "../ui/Spinner.js";
import { cx } from "../ui/cx.js";
import { copyText } from "../utils/clipboard.js";
import {
  buildPdfPreviewUrl,
  canRenderInlinePdf,
  decodeDataUrl,
  getDocumentInfo,
  truncateDocumentText,
  type DocumentInfo,
} from "../utils/documentViewer.js";
import { renderMarkdown, subscribeMarkdownFeatures } from "../utils/markdown.js";
import { formatFileSize } from "./FileCard.js";
import "../styles/file-viewer.css";

export interface DocumentModalProps {
  open: boolean;
  attachment: Attachment | null;
  onClose: () => void;
}

const PHONE_QUERY = "(max-width: 640px)";

export const DocumentModal: React.FC<DocumentModalProps> = ({ open, attachment, onClose }) => {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const documentInfo: DocumentInfo = useMemo(() => {
    if (!attachment) return { kind: "unsupported", label: "文件" };
    return getDocumentInfo(attachment.name ?? "", attachment.mimeType);
  }, [attachment]);

  const [inlinePdfSupported, setInlinePdfSupported] = useState<boolean>(() => canRenderInlinePdf());
  useEffect(() => {
    setInlinePdfSupported(canRenderInlinePdf());
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(PHONE_QUERY);
    const update = () => setInlinePdfSupported(canRenderInlinePdf());
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">(() => {
    if (!open || !attachment) return "idle";
    const info = getDocumentInfo(attachment.name ?? "", attachment.mimeType);
    if (info.kind === "unsupported") return "ready";
    if (info.kind === "pdf" && !canRenderInlinePdf()) return "ready";
    return "loading";
  });
  const [content, setContent] = useState<string | null>(null);
  const [pdfBlobUrl, setPdfBlobUrl] = useState<string | null>(null);
  const [pdfFailed, setPdfFailed] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [markdownVersion, refreshMarkdown] = useState(0);
  useEffect(() => subscribeMarkdownFeatures(() => refreshMarkdown((version) => version + 1)), []);

  // Synchronize dialog open state and focus close button so Esc works even with embedded PDFs
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return;
    if (open && !dialog.open) {
      dialog.showModal();
      dialog.querySelector<HTMLElement>(".file-viewer-close button")?.focus({ preventScroll: true });
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Load document content
  useEffect(() => {
    setPdfBlobUrl(null);
    setPdfFailed(false);
    setCopied(false);
    if (!open || !attachment) {
      setStatus("idle");
      setContent(null);
      setErrorMsg(null);
      return;
    }

    if (documentInfo.kind === "unsupported") {
      setStatus("ready");
      return;
    }

    if (documentInfo.kind === "pdf" && !inlinePdfSupported) {
      setStatus("ready");
      return;
    }

    let active = true;
    let previewUrl: string | undefined;
    setStatus("loading");
    setErrorMsg(null);

    const abortController = new AbortController();
    const inlineData = decodeDataUrl(attachment.url);

    if (inlineData !== null) {
      if (documentInfo.kind === "pdf") {
        const url = URL.createObjectURL(new Blob([inlineData.bytes], { type: "application/pdf" }));
        previewUrl = url;
        setPdfBlobUrl(url);
        setStatus("ready");
      } else {
        setContent(new TextDecoder().decode(inlineData.bytes));
        setStatus("ready");
      }
      return () => {
        active = false;
        if (previewUrl !== undefined) URL.revokeObjectURL(previewUrl);
      };
    }

    if (documentInfo.kind === "pdf") {
      fetch(attachment.url, { credentials: "include", signal: abortController.signal })
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
          return res.blob();
        })
        .then((blob) => {
          if (!active) return;
          const url = URL.createObjectURL(new Blob([blob], { type: "application/pdf" }));
          previewUrl = url;
          setPdfBlobUrl(url);
          setStatus("ready");
        })
        .catch((err: unknown) => {
          if (!active || abortController.signal.aborted) return;
          setErrorMsg(err instanceof Error ? err.message : "加载 PDF 失败");
          setStatus("error");
        });
    } else {
      // Markdown, text or code
      fetch(attachment.url, { credentials: "include", signal: abortController.signal })
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
          return res.text();
        })
        .then((text) => {
          if (!active) return;
          setContent(text);
          setStatus("ready");
        })
        .catch((err: unknown) => {
          if (!active || abortController.signal.aborted) return;
          setErrorMsg(err instanceof Error ? err.message : "加载文档内容失败");
          setStatus("error");
        });
    }

    return () => {
      active = false;
      abortController.abort();
      if (previewUrl !== undefined) URL.revokeObjectURL(previewUrl);
    };
  }, [open, attachment, documentInfo.kind, inlinePdfSupported, reloadKey]);

  // Capture-phase Escape key handler so one Esc closes the viewer cleanly even over PDF iframes
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [open, onClose]);

  const preview = useMemo(() => {
    if (content === null) return null;
    return truncateDocumentText(content);
  }, [content]);

  // Markdown HTML
  const markdownHtml = useMemo(() => {
    if (documentInfo.kind !== "markdown" || preview === null) return "";
    return renderMarkdown(preview.text);
  }, [documentInfo.kind, preview, markdownVersion]);

  // Handle copy text
  const handleCopy = useCallback(async () => {
    if (content === null || copied) return;
    const ok = await copyText(content);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  }, [content, copied]);

  // Markdown click delegation for code block copy, download, expand, and external links
  const handleMarkdownClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;

    const expandBtn = target.closest(".code-expand-btn") as HTMLButtonElement | null;
    if (expandBtn) {
      const codeBlock = expandBtn.closest(".code-block");
      if (codeBlock) {
        const expanded = codeBlock.classList.toggle("is-expanded");
        expandBtn.setAttribute("aria-expanded", String(expanded));
        expandBtn.textContent = expanded ? "收起代码" : (expandBtn.dataset["label"] ?? "展开全部");
      }
      return;
    }

    // Code block copy button
    const copyBtn = target.closest(".code-copy-btn") as HTMLElement | null;
    if (copyBtn) {
      const rawCode = copyBtn.getAttribute("data-code");
      if (rawCode) {
        const code = decodeURIComponent(rawCode);
        void copyText(code).then((ok) => {
          if (!ok) return;
          const labelEl = copyBtn.querySelector(".code-btn-text") ?? copyBtn;
          labelEl.textContent = "已复制";
          copyBtn.classList.add("is-copied");
          setTimeout(() => {
            labelEl.textContent = "复制";
            copyBtn.classList.remove("is-copied");
          }, 2000);
        });
      }
      return;
    }

    // Code block download button
    const downloadBtn = target.closest(".code-download-btn") as HTMLElement | null;
    if (downloadBtn) {
      const rawCode = downloadBtn.getAttribute("data-code");
      const filename = downloadBtn.getAttribute("data-filename") ?? "snippet.txt";
      if (rawCode) {
        const code = decodeURIComponent(rawCode);
        const blob = new Blob([code], { type: "text/plain;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      }
      return;
    }

    // External link: open in new tab
    const anchor = target.closest("a");
    if (anchor && anchor.href && /^https?:\/\//i.test(anchor.href)) {
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
    }
  }, []);

  if (!open || !attachment) return null;

  const fileName = attachment.name ?? "文档";
  const sizeLabel = attachment.size !== undefined ? formatFileSize(attachment.size) : undefined;
  const metaText = sizeLabel !== undefined ? `${documentInfo.label} · ${sizeLabel}` : documentInfo.label;
  const isTextLike = documentInfo.kind === "markdown" || documentInfo.kind === "code" || documentInfo.kind === "text";
  const isPdfFallback = documentInfo.kind === "pdf" && (!inlinePdfSupported || pdfFailed);
  const isInlinePdf = documentInfo.kind === "pdf" && inlinePdfSupported && !pdfFailed;

  const truncationBanner = preview?.truncated ? (
    <div className="document-modal-truncated">
      <span>文件较大，仅显示前 {preview.shownLines} 行</span>
      <a href={attachment.url} download={fileName} className="document-modal-truncated-link">
        下载
      </a>
    </div>
  ) : null;

  return (
    <dialog
      ref={dialogRef}
      className="document-modal"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onMouseDown={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label={`预览文档：${fileName}`}
    >
      <div className="document-modal__panel">
        {/* Shared calm dark viewer header */}
        <header className="file-viewer-head document-modal__head" onMouseDown={(e) => e.stopPropagation()}>
          <div className="file-viewer-identity">
            <h2 className="file-viewer-title document-modal__title" title={fileName}>
              {fileName}
            </h2>
            <span className="file-viewer-meta document-modal__meta">{metaText}</span>
          </div>

          <div className="file-viewer-actions document-modal__head-right">
            {isTextLike && content !== null && (
              <button
                type="button"
                className="file-viewer-action"
                onClick={handleCopy}
                title="复制内容"
                aria-label={copied ? "已复制内容" : "复制文档内容"}
              >
                {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                <span>{copied ? "已复制" : "复制"}</span>
              </button>
            )}

            <a
              href={attachment.url}
              download={fileName}
              className="file-viewer-action"
              title="下载文件"
              aria-label={`下载 ${fileName}`}
            >
              <Download size={14} aria-hidden="true" />
              <span>下载</span>
            </a>

            <div className="file-viewer-close">
              <IconButton
                icon={X}
                label="关闭预览"
                size="sm"
                variant="ghost"
                onClick={onClose}
              />
            </div>
          </div>
        </header>

        {/* Body: clicking empty dark margin outside the sheet closes the viewer */}
        <div
          className={cx(
            "document-modal__body",
            isInlinePdf && "document-modal__body--pdf",
          )}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) onClose();
          }}
        >
          {status === "loading" && (
            <div className="document-modal-loading">
              <Spinner size={20} />
              <span>正在加载文档…</span>
            </div>
          )}

          {status === "error" && (
            <div className="document-modal-card document-modal-error">
              <AlertCircle size={36} aria-hidden="true" className="document-modal-error-icon" />
              <p className="document-modal-error-msg">
                {errorMsg ?? "加载失败，请检查网络或直接下载查看"}
              </p>
              <div className="document-modal-error-actions">
                <button
                  type="button"
                  className="document-modal-secondary-btn"
                  onClick={() => setReloadKey((k) => k + 1)}
                >
                  <RefreshCw size={14} aria-hidden="true" />
                  <span>重新加载</span>
                </button>
                <a
                  href={attachment.url}
                  download={fileName}
                  className="document-modal-primary-btn"
                >
                  <Download size={14} aria-hidden="true" />
                  <span>下载文件</span>
                </a>
              </div>
            </div>
          )}

          {status === "ready" && documentInfo.kind === "markdown" && preview && (
            <div className="document-modal-sheet document-modal-sheet--markdown">
              <div
                className="document-modal-markdown markdown-body"
                dangerouslySetInnerHTML={{ __html: markdownHtml }}
                onClick={handleMarkdownClick}
              />
              {truncationBanner}
            </div>
          )}

          {status === "ready" && (documentInfo.kind === "code" || documentInfo.kind === "text") && preview && (
            <div className="document-modal-sheet document-modal-sheet--code">
              <div className="document-modal-code">
                <div className="document-modal-code-gutter" aria-hidden="true">
                  {preview.lines.map((_, i) => (
                    <div key={i} className="document-modal-line-number">
                      {i + 1}
                    </div>
                  ))}
                </div>
                <pre className="document-modal-code-content">
                  <code>{preview.text}</code>
                </pre>
              </div>
              {truncationBanner}
            </div>
          )}

          {status === "ready" && isInlinePdf && pdfBlobUrl && (
            <div
              className="document-modal-pdf-stage"
              onMouseDown={(e) => {
                if (e.target === e.currentTarget) onClose();
              }}
            >
              <iframe
                src={buildPdfPreviewUrl(pdfBlobUrl)}
                title={fileName}
                className="document-modal-pdf"
                onError={() => setPdfFailed(true)}
              />
            </div>
          )}

          {status === "ready" && isPdfFallback && (
            <div className="document-modal-card document-modal-pdf-fallback">
              <FileText size={40} aria-hidden="true" className="document-modal-card-icon" />
              <p className="document-modal-card-title">{fileName}</p>
              <p className="document-modal-card-meta">{metaText}</p>
              <p className="document-modal-card-desc">当前环境暂不支持内嵌预览，请下载后查看。</p>
              <a
                href={attachment.url}
                download={fileName}
                className="document-modal-primary-btn"
              >
                <Download size={14} aria-hidden="true" />
                <span>下载</span>
              </a>
            </div>
          )}

          {status === "ready" && documentInfo.kind === "unsupported" && (
            <div className="document-modal-card document-modal-unsupported">
              <FileText size={40} aria-hidden="true" className="document-modal-card-icon" />
              <p className="document-modal-card-title">{fileName}</p>
              <p className="document-modal-unsupported-msg">此文件格式暂不支持在线预览，请下载后查看。</p>
              <a
                href={attachment.url}
                download={fileName}
                className="document-modal-primary-btn"
              >
                <Download size={14} aria-hidden="true" />
                <span>下载文件</span>
              </a>
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
};
