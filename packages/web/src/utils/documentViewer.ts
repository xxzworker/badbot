/**
 * Document detection and metadata helper for online file viewing.
 * Identifies Markdown, plain text, source code, and PDF files.
 */

export type DocumentKind = "markdown" | "code" | "text" | "pdf" | "unsupported";

export interface DocumentInfo {
  kind: DocumentKind;
  language?: string;
  label: string;
}

const EXT_MAP: Record<string, { kind: DocumentKind; language?: string; label: string }> = {
  // Markdown
  md: { kind: "markdown", label: "Markdown" },
  markdown: { kind: "markdown", label: "Markdown" },

  // PDF
  pdf: { kind: "pdf", label: "PDF" },

  // Web / Scripts
  ts: { kind: "code", language: "typescript", label: "TypeScript" },
  tsx: { kind: "code", language: "tsx", label: "TSX" },
  js: { kind: "code", language: "javascript", label: "JavaScript" },
  jsx: { kind: "code", language: "jsx", label: "JSX" },
  mjs: { kind: "code", language: "javascript", label: "JavaScript" },
  cjs: { kind: "code", language: "javascript", label: "JavaScript" },
  html: { kind: "code", language: "html", label: "HTML" },
  htm: { kind: "code", language: "html", label: "HTML" },
  css: { kind: "code", language: "css", label: "CSS" },
  scss: { kind: "code", language: "css", label: "SCSS" },
  less: { kind: "code", language: "css", label: "Less" },

  // Data / Configuration
  json: { kind: "code", language: "json", label: "JSON" },
  yaml: { kind: "code", language: "yaml", label: "YAML" },
  yml: { kind: "code", language: "yaml", label: "YAML" },
  toml: { kind: "code", language: "toml", label: "TOML" },
  xml: { kind: "code", language: "xml", label: "XML" },
  svg: { kind: "code", language: "xml", label: "SVG" },
  sql: { kind: "code", language: "sql", label: "SQL" },

  // Programming languages
  py: { kind: "code", language: "python", label: "Python" },
  go: { kind: "code", language: "go", label: "Go" },
  rs: { kind: "code", language: "rust", label: "Rust" },
  java: { kind: "code", language: "java", label: "Java" },
  c: { kind: "code", language: "c", label: "C" },
  h: { kind: "code", language: "c", label: "C" },
  cpp: { kind: "code", language: "cpp", label: "C++" },
  hpp: { kind: "code", language: "cpp", label: "C++" },
  cc: { kind: "code", language: "cpp", label: "C++" },
  cs: { kind: "code", language: "csharp", label: "C#" },
  rb: { kind: "code", language: "ruby", label: "Ruby" },
  php: { kind: "code", language: "php", label: "PHP" },
  sh: { kind: "code", language: "bash", label: "Shell" },
  bash: { kind: "code", language: "bash", label: "Shell" },
  zsh: { kind: "code", language: "bash", label: "Shell" },
  swift: { kind: "code", language: "swift", label: "Swift" },
  kt: { kind: "code", language: "kotlin", label: "Kotlin" },
  diff: { kind: "code", language: "diff", label: "Diff" },
  patch: { kind: "code", language: "diff", label: "Diff" },

  // Plain text & logs
  txt: { kind: "text", label: "纯文本" },
  text: { kind: "text", label: "纯文本" },
  log: { kind: "text", label: "日志" },
  csv: { kind: "text", label: "CSV" },
  tsv: { kind: "text", label: "TSV" },
  env: { kind: "text", label: "配置" },
  ini: { kind: "text", label: "配置" },
  conf: { kind: "text", label: "配置" },
};

/**
 * Determine the preview category, language, and display label for a document.
 */
export function getDocumentInfo(fileName: string, mimeType?: string): DocumentInfo {
  const dotIndex = fileName.lastIndexOf(".");
  const ext = dotIndex >= 0 ? fileName.slice(dotIndex + 1).toLowerCase() : "";
  const match = EXT_MAP[ext];
  if (match !== undefined) return match;

  if (mimeType !== undefined) {
    const mime = mimeType.toLowerCase();
    if (mime.includes("markdown")) return { kind: "markdown", label: "Markdown" };
    if (mime.includes("pdf")) return { kind: "pdf", label: "PDF" };
    if (mime.includes("json")) return { kind: "code", language: "json", label: "JSON" };
    if (mime.includes("yaml")) return { kind: "code", language: "yaml", label: "YAML" };
    if (mime.startsWith("text/")) return { kind: "text", label: "纯文本" };
  }

  return { kind: "unsupported", label: "文件" };
}

/**
 * Return true if the document can be viewed online in the document viewer.
 */
export function isPreviewableDocument(fileName: string, mimeType?: string): boolean {
  return getDocumentInfo(fileName, mimeType).kind !== "unsupported";
}

export const MAX_PREVIEW_LINES = 2000;
export const MAX_PREVIEW_CHARS = 500_000;
export const PDF_VIEWER_PARAMS = "toolbar=0&navpanes=0&view=FitH";
export const PDF_INLINE_MIN_WIDTH = 641;

export interface TruncatedDocumentText {
  text: string;
  lines: string[];
  truncated: boolean;
  shownLines: number;
}

/**
 * Cap oversized text/markdown previews by character count and line count so large files stay responsive.
 */
export function truncateDocumentText(
  raw: string,
  maxLines = MAX_PREVIEW_LINES,
  maxChars = MAX_PREVIEW_CHARS,
): TruncatedDocumentText {
  let candidate = raw;
  let charTruncated = false;

  if (candidate.length > maxChars) {
    charTruncated = true;
    candidate = candidate.slice(0, maxChars);
    const lastNewline = candidate.lastIndexOf("\n");
    if (lastNewline > 0) {
      candidate = candidate.slice(0, lastNewline);
    }
  }

  const allLines = candidate.split("\n");
  const lineTruncated = allLines.length > maxLines;
  const lines = lineTruncated ? allLines.slice(0, maxLines) : allLines;
  const text = lineTruncated ? lines.join("\n") : candidate;

  return {
    text,
    lines,
    truncated: charTruncated || lineTruncated,
    shownLines: lines.length,
  };
}

/**
 * Append native viewer parameters so embedded PDFs hide browser toolbars and fit horizontally.
 */
export function buildPdfPreviewUrl(blobUrl: string): string {
  return `${blobUrl}#${PDF_VIEWER_PARAMS}`;
}

export interface PdfEnvironment {
  userAgent?: string;
  maxTouchPoints?: number;
  pdfViewerEnabled?: boolean | undefined;
  viewportWidth?: number | undefined;
}

/**
 * Decode a `data:` URL into bytes and MIME type without calling fetch() (which CSP connect-src blocks).
 */
export function decodeDataUrl(url: string): { mimeType: string; bytes: Uint8Array<ArrayBuffer> } | null {
  if (!url.startsWith("data:")) return null;
  const comma = url.indexOf(",");
  if (comma === -1) return null;
  const header = url.slice(5, comma);
  const payload = url.slice(comma + 1);
  const isBase64 = /;base64$/i.test(header);
  const mimeType = header.replace(/;base64$/i, "").split(";")[0] || "application/octet-stream";

  if (isBase64) {
    const binary = atob(payload);
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return { mimeType, bytes };
  }

  const encoded = new TextEncoder().encode(decodeURIComponent(payload));
  const bytes = new Uint8Array(new ArrayBuffer(encoded.length));
  bytes.set(encoded);
  return { mimeType, bytes };
}

/**
 * Return true when an embedded PDF iframe is expected to render cleanly without mobile/WebView limitations.
 */
export function canRenderInlinePdf(env?: PdfEnvironment): boolean {
  const nav = typeof navigator !== "undefined" ? navigator : undefined;
  const ua = env?.userAgent ?? nav?.userAgent ?? "";
  const maxTouchPoints = env?.maxTouchPoints ?? nav?.maxTouchPoints ?? 0;
  const pdfViewerEnabled = env && "pdfViewerEnabled" in env
    ? env.pdfViewerEnabled
    : (nav as (Navigator & { pdfViewerEnabled?: boolean }) | undefined)?.pdfViewerEnabled;
  const viewportWidth = env && "viewportWidth" in env
    ? env.viewportWidth
    : typeof window !== "undefined"
      ? window.innerWidth
      : undefined;

  if (pdfViewerEnabled === false) return false;
  if (viewportWidth !== undefined && viewportWidth < PDF_INLINE_MIN_WIDTH) return false;
  if (/iP(?:hone|ad|od)/i.test(ua)) return false;
  if (/Macintosh/i.test(ua) && maxTouchPoints > 1) return false;
  if (/Android/i.test(ua)) return false;
  return true;
}
