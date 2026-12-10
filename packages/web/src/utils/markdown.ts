type PrismModule = typeof import("prismjs");
type KatexModule = typeof import("katex").default;
type MarkedParser = typeof import("marked").marked;
type Purifier = typeof import("dompurify").default;
let markedParser: MarkedParser | null = null;
let purifier: Purifier | null = null;
let markdownPromise: Promise<void> | null = null;
let prism: PrismModule | null = null;
let katex: KatexModule | null = null;
let codePromise: Promise<void> | null = null;
let mathPromise: Promise<void> | null = null;
const featureListeners = new Set<() => void>();

function featureLoaded(): void {
  // Clear cached plain-text renders so subscribers get highlighted/typeset HTML on re-render.
  renderCache.clear();
  for (const listener of featureListeners) listener();
}

// The parser and its sanitizer travel in one lazy chunk (vite.config.ts "markdown"), out of the first
// screen's bundle. preloadMarkdown() starts it at boot, in parallel with the socket and the history,
// so by the time messages arrive it is almost always ready; until then a bubble shows escaped text.
function ensureMarkdownRuntime(notify = true): Promise<void> {
  markdownPromise ??= Promise.all([import("marked"), import("dompurify")])
    .then(([markedModule, purifyModule]) => {
      markedParser = markedModule.marked;
      purifier = purifyModule.default;
      configureMarkdown(markedParser);
    })
    .then(() => {
      if (notify) featureLoaded();
    }, () => undefined);
  return markdownPromise;
}

/** Starts loading the markdown runtime (main.tsx calls it at boot). */
export function preloadMarkdown(): void {
  void ensureMarkdownRuntime();
}

function ensureCode(notify = true): Promise<void> {
  // The core and its grammars, in the order they must run (see prismLanguages.ts).
  codePromise ??= import("./prismLanguages.js")
    .then((module) => { prism = module.default; }, () => undefined)
    .then(() => {
      if (notify) featureLoaded();
    });
  return codePromise;
}

function ensureMath(notify = true): Promise<void> {
  // Its stylesheet travels with it: only a message with math pays for either.
  mathPromise ??= Promise.all([import("katex"), import("katex/dist/katex.min.css")])
    .then(([module]) => { katex = module.default; }, () => undefined)
    .then(() => {
      if (notify) featureLoaded();
    });
  return mathPromise;
}

/** Both optional bundles (tests). */
export function ensureMarkdownFeatures(): Promise<void> {
  return Promise.all([ensureMarkdownRuntime(false), ensureCode(false), ensureMath(false)]).then(() => {
    featureLoaded();
  });
}

export function subscribeMarkdownFeatures(listener: () => void): () => void {
  featureListeners.add(listener);
  return () => featureListeners.delete(listener);
}

const LANG_MAP: Record<string, string> = {
  ts: "typescript",
  typescript: "typescript",
  tsx: "tsx",
  js: "javascript",
  javascript: "javascript",
  jsx: "jsx",
  py: "python",
  python: "python",
  sh: "bash",
  bash: "bash",
  shell: "bash",
  zsh: "bash",
  json: "json",
  yml: "yaml",
  yaml: "yaml",
  sql: "sql",
  md: "markdown",
  markdown: "markdown",
  rs: "rust",
  rust: "rust",
  go: "go",
  golang: "go",
  diff: "diff",
  docker: "docker",
  dockerfile: "docker",
  html: "markup",
  xml: "markup",
  svg: "markup",
  css: "css",
  c: "c",
  cpp: "cpp",
};

const DISPLAY_NAMES: Record<string, string> = {
  typescript: "TypeScript",
  tsx: "TSX",
  javascript: "JavaScript",
  jsx: "JSX",
  python: "Python",
  bash: "Bash",
  json: "JSON",
  yaml: "YAML",
  sql: "SQL",
  markdown: "Markdown",
  rust: "Rust",
  go: "Go",
  diff: "Diff",
  docker: "Dockerfile",
  markup: "HTML",
  css: "CSS",
  c: "C",
  cpp: "C++",
};

export function inferCodeFilename(lang: string, code: string): string {
  const firstLine = code.split("\n", 1)[0] || "";
  const commentMatch = firstLine.match(
    /^(?:\/\/|#|\/\*)\s*(?:file(?:name)?:\s*)?([a-zA-Z0-9_\-./]+\.[a-zA-Z0-9]+)/i,
  );
  if (commentMatch?.[1]) {
    const filename = commentMatch[1].split("/").pop();
    if (filename) return filename;
  }
  const extensions: Record<string, string> = {
    typescript: "snippet.ts",
    tsx: "component.tsx",
    javascript: "snippet.js",
    jsx: "component.jsx",
    python: "script.py",
    bash: "script.sh",
    json: "data.json",
    yaml: "config.yaml",
    sql: "query.sql",
    markdown: "document.md",
    rust: "main.rs",
    go: "main.go",
    diff: "patch.diff",
    docker: "Dockerfile",
    markup: "index.html",
    css: "styles.css",
    c: "main.c",
    cpp: "main.cpp",
  };
  return extensions[lang.toLowerCase()] || "snippet.txt";
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/"/g, "&quot;");
}

const CODE_FOLD_LINES = 30;
const SKILL_LINK_PREFIX = "/settings/memory#skill-";

function highlightCode(
  code: string,
  rawLang: string | undefined,
): { html: string; displayLang: string; canonicalLang: string } {
  const raw = rawLang ? rawLang.trim().toLowerCase() : "";
  const canonical = LANG_MAP[raw] || raw;
  const displayLang = DISPLAY_NAMES[canonical] || (raw ? raw.toUpperCase() : "Code");

  // Only a fence that names a language needs a grammar.
  if (canonical !== "" && prism === null) void ensureCode();
  const grammar = canonical && prism ? prism.languages[canonical] : undefined;
  if (grammar) {
    try {
      return {
        html: prism!.highlight(code, grammar, canonical),
        displayLang,
        canonicalLang: canonical,
      };
    } catch {
      // Fall through to plain text escaping on syntax error
    }
  }

  return {
    html: escapeHtml(code),
    displayLang,
    canonicalLang: canonical || "plaintext",
  };
}

function configureMarkdown(marked: MarkedParser): void {
  marked.setOptions({
    gfm: true,
    breaks: true,
  });

  marked.use({
    extensions: [
      {
        name: "blockMath",
        level: "block",
        start(src) {
          return src.indexOf("$$");
        },
        tokenizer(src) {
          const match = /^\$\$([\s\S]+?)\$\$/.exec(src);
          if (match && match[1] !== undefined) {
            return {
              type: "blockMath",
              raw: match[0],
              text: match[1].trim(),
            };
          }
          return undefined;
        },
        renderer(token) {
          const mathToken = token as unknown as { text: string };
          const text = mathToken.text || "";
          if (katex === null) {
            void ensureMath();
            return `<div class="katex-block katex-pending">${escapeHtml(text)}</div>\n`;
          }
          try {
            return `<div class="katex-block">${katex.renderToString(text, { displayMode: true, throwOnError: false })}</div>\n`;
          } catch {
            return `<div class="katex-block katex-error">${escapeHtml(text)}</div>\n`;
          }
        },
      },
      {
        name: "inlineMath",
        level: "inline",
        start(src) {
          return src.indexOf("$");
        },
        tokenizer(src) {
          const match = /^\$(?!\s)([^$\n]+?)(?<!\s)\$/.exec(src);
          if (match && match[1] !== undefined) {
            return {
              type: "inlineMath",
              raw: match[0],
              text: match[1].trim(),
            };
          }
          return undefined;
        },
        renderer(token) {
          const mathToken = token as unknown as { text: string };
          const text = mathToken.text || "";
          if (katex === null) {
            void ensureMath();
            return `<span class="katex-inline katex-pending">${escapeHtml(text)}</span>`;
          }
          try {
            return `<span class="katex-inline">${katex.renderToString(text, { displayMode: false, throwOnError: false })}</span>`;
          } catch {
            return `<span class="katex-inline katex-error">${escapeHtml(text)}</span>`;
          }
        },
      },
    ],
    renderer: {
      // `[name](/settings/memory#skill-name)` renders as a pill; the chat's settings-link handler opens it in place.
      link({ href, title, tokens }) {
        if (!href.startsWith(SKILL_LINK_PREFIX)) return false;
        const titleAttr = title ? ` title="${escapeAttr(title)}"` : "";
        return `<a href="${escapeAttr(href)}" class="skill-pill"${titleAttr}>${this.parser.parseInline(tokens)}</a>`;
      },
      code({ text, lang }) {
        return renderCodeBlock(text, lang);
      },
    },
  });
}

function renderCodeBlock(text: string, lang: string | undefined): string {
  const { html, displayLang, canonicalLang } = highlightCode(text, lang);
  const filename = inferCodeFilename(canonicalLang, text);
  const encoded = encodeURIComponent(text);
  const lines = text.split("\n").length;
  const fold = lines > CODE_FOLD_LINES;

  return `
<div class="code-block${fold ? " is-long" : ""}" data-lang="${displayLang}">
  <div class="code-block-header">
    <span class="code-block-lang">${displayLang}</span>
    <div class="code-block-actions">
      <button class="code-action-btn code-copy-btn" data-code="${encoded}" aria-label="复制代码" title="复制代码">
        <svg class="code-btn-icon code-btn-icon-copy" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2z"/><path d="M4 16a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2"/></svg>
        <svg class="code-btn-icon code-btn-icon-done" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
        <span class="code-btn-text">复制</span>
      </button>
      <button class="code-action-btn code-download-btn" data-code="${encoded}" data-filename="${filename}" aria-label="下载文件" title="下载为文件">
        <span class="code-btn-text">下载</span>
      </button>
    </div>
  </div>
  <pre><code class="language-${canonicalLang}">${html}</code></pre>${fold ? `\n  <button class="code-expand-btn" aria-expanded="false" data-label="展开全部 ${lines} 行">展开全部 ${lines} 行</button>` : ""}
</div>
`;
}

function stripDangerousTags(html: string): string {
  return html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "")
    .replace(/\bon\w+\s*=\s*(?:'[^']*'|"[^"]*"|[^\s>]+)/gi, "")
    .replace(/<iframe\b[^<]*(?:(?!<\/iframe>)<[^<]*)*<\/iframe>/gi, "");
}

// Switching chats remounts every bubble, and parsing + sanitizing each one again was most of what a
// switch cost. The HTML depends only on the text, so recent results are kept; a Map iterates in
// insertion order, which makes the first key the least recently used.
const RENDER_CACHE_LIMIT = 600;
const renderCache = new Map<string, string>();

/**
 * Safely parse markdown string to sanitized HTML.
 */
export function renderMarkdown(raw: string): string {
  if (!raw) return "";
  if (markedParser === null) {
    // Escaped text for the moment before the runtime lands; its load re-renders every bubble.
    void ensureMarkdownRuntime();
    return `<p>${escapeHtml(raw).replace(/\r?\n/g, "<br>")}</p>`;
  }
  const cached = renderCache.get(raw);
  if (cached !== undefined) {
    renderCache.delete(raw);
    renderCache.set(raw, cached);
    return cached;
  }
  const html = renderMarkdownUncached(raw);
  renderCache.set(raw, html);
  if (renderCache.size > RENDER_CACHE_LIMIT) {
    const oldest = renderCache.keys().next().value;
    if (oldest !== undefined) renderCache.delete(oldest);
  }
  return html;
}

function renderMarkdownUncached(raw: string): string {
  try {
    const parsed = markedParser?.parse(raw) ?? "";
    let html = typeof parsed === "string" ? parsed : "";

    // A wide table gets its own scroll box instead of squeezing its columns until words break
    // mid-word; marked never nests tables, so one wrapper per table is enough.
    html = html.replaceAll("<table>", '<div class="table-scroll"><table>').replaceAll("</table>", "</table></div>");

    // In a browser DOMPurify does the full sanitization; without a DOM (tests, Node) it has no sanitize.
    if (typeof purifier?.sanitize === "function") {
      return purifier.sanitize(html, {
        ALLOWED_TAGS: [
          "div", "button", "p", "br", "strong", "em", "u", "s", "blockquote", "code", "pre", "ul", "ol", "li",
          "h1", "h2", "h3", "h4", "h5", "h6", "a", "span", "table", "thead", "tbody", "tr", "th", "td", "hr",
          // SVG & MathML tags for KaTeX
          "svg", "path", "math", "semantics", "mrow", "mi", "mo", "msup", "msub", "msubsup", "mn", "msqrt",
          "mfrac", "annotation", "mtext",
        ],
        ALLOWED_ATTR: [
          "href", "target", "rel", "class", "style", "aria-hidden", "aria-expanded", "viewBox", "xmlns", "width",
          "height", "preserveAspectRatio", "d", "display", "encoding", "data-code", "data-filename", "data-lang",
          "data-label",
          // An ordered list cut by a top-level block (a code fence, a paragraph) resumes at its number.
          "start", "aria-label", "title",
        ],
      });
    }

    // Node/SSR fallback: strip dangerous scripts and handlers
    return stripDangerousTags(html);
  } catch {
    // Plain text fallback
    const escaped = escapeHtml(raw);
    return `<p>${escaped}</p>`;
  }
}
