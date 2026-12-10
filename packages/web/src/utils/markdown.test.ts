// @vitest-environment jsdom
import { beforeAll, describe, it, expect } from "vitest";
import { ensureMarkdownFeatures, renderMarkdown, inferCodeFilename } from "./markdown.js";
import { splitBubbles } from "./bubbles.js";

beforeAll(async () => {
  await ensureMarkdownFeatures();
});

describe("markdown rendering", () => {
  it("renders plain paragraph", () => {
    const html = renderMarkdown("Hello world");
    expect(html).toContain("<p>Hello world</p>");
  });

  it("highlights typescript code with language badge and copy/download buttons", () => {
    const md = "```ts\nconst greeting: string = 'hello';\n```";
    const html = renderMarkdown(md);

    expect(html).toContain('class="code-block"');
    expect(html).toContain('class="code-block-lang"');
    expect(html).toContain("TypeScript");
    expect(html).toContain('class="code-action-btn code-copy-btn"');
    expect(html).toContain('class="code-action-btn code-download-btn"');
    expect(html).toContain('data-filename="snippet.ts"');
    // Prism token highlighting
    expect(html).toContain('class="token keyword"');
    expect(html).toContain('class="token string"');
  });

  it("highlights python code correctly", () => {
    const md = "```python\ndef add(a: int, b: int) -> int:\n    return a + b\n```";
    const html = renderMarkdown(md);

    expect(html).toContain("Python");
    expect(html).toContain('class="token keyword"');
    expect(html).toContain('data-filename="script.py"');
  });

  it("highlights json code correctly", () => {
    const md = '```json\n{"name": "pibot", "version": 1}\n```';
    const html = renderMarkdown(md);

    expect(html).toContain("JSON");
    expect(html).toContain('class="token property"');
    expect(html).toContain('data-filename="data.json"');
  });

  it("falls back gracefully for unknown languages", () => {
    const md = "```unknownlang\nfoo bar baz\n```";
    const html = renderMarkdown(md);

    expect(html).toContain('class="code-block"');
    expect(html).toContain("UNKNOWNLANG");
    expect(html).toContain("foo bar baz");
  });

  it("sanitizes malicious html and scripts", () => {
    const md = "**bold text** with <script>alert('xss')</script>";
    const html = renderMarkdown(md);

    expect(html).not.toContain("<script");
    expect(html).not.toContain("alert");
    expect(html).toContain("<strong>bold text</strong>");
  });

  it("renders inline math with KaTeX", () => {
    const md = "The formula is $E = mc^2$ in physics.";
    const html = renderMarkdown(md);

    expect(html).toContain('class="katex-inline"');
    expect(html).toContain('class="katex"');
    expect(html).toContain("E");
    expect(html).toContain("m");
  });

  it("renders block math with KaTeX", () => {
    const md = "$$\\int_{0}^{\\infty} e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}$$";
    const html = renderMarkdown(md);

    expect(html).toContain('class="katex-block"');
    expect(html).toContain('class="katex-display"');
  });

  it("does not treat regular currency as math", () => {
    const md = "The apple costs $5 and the banana costs $10.";
    const html = renderMarkdown(md);

    expect(html).not.toContain('class="katex-inline"');
    expect(html).toContain("$5");
    expect(html).toContain("$10");
  });

  it("renders markdown tables properly", () => {
    const md = "| Name | Role |\n| --- | --- |\n| Alice | Admin |\n| Bob | User |";
    const html = renderMarkdown(md);

    expect(html).toContain("<table>");
    expect(html).toContain("<th>Name</th>");
    expect(html).toContain("<td>Alice</td>");
  });

  it("wraps a table in its own scroll box so wide tables do not squeeze", () => {
    const md = "| a | b |\n| --- | --- |\n| 1 | 2 |";
    const html = renderMarkdown(md);

    expect(html).toContain('<div class="table-scroll"><table>');
    expect(html).toContain("</table></div>");
  });

  it("folds code blocks over 30 lines while keeping aria-expanded through DOMPurify", () => {
    const lines30 = Array.from({ length: 30 }, (_, i) => `const line${i + 1} = ${i + 1};`).join("\n");
    const html30 = renderMarkdown(`\`\`\`ts\n${lines30}\n\`\`\``);
    expect(html30).toContain('class="code-block"');
    expect(html30).not.toContain("is-long");
    expect(html30).not.toContain("code-expand-btn");

    const lines31 = Array.from({ length: 31 }, (_, i) => `const line${i + 1} = ${i + 1};`).join("\n");
    const html31 = renderMarkdown(`\`\`\`ts\n${lines31}\n\`\`\``);
    expect(html31).toContain('class="code-block is-long"');
    expect(html31).toContain('class="code-expand-btn"');
    expect(html31).toContain('aria-expanded="false"');
    expect(html31).toContain("展开全部 31 行");
    expect(html31).toContain(`data-code="${encodeURIComponent(lines31)}"`);
  });
});

describe("inferCodeFilename", () => {
  it("extracts filename from first line comment", () => {
    expect(inferCodeFilename("typescript", "// src/components/Button.tsx\nexport const Button = () => {}")).toBe("Button.tsx");
    expect(inferCodeFilename("python", "# filename: compute_stats.py\nimport numpy as np")).toBe("compute_stats.py");
  });

  it("falls back to default extensions based on language", () => {
    expect(inferCodeFilename("typescript", "const a = 1;")).toBe("snippet.ts");
    expect(inferCodeFilename("python", "x = 1")).toBe("script.py");
    expect(inferCodeFilename("bash", "echo hi")).toBe("script.sh");
    expect(inferCodeFilename("json", "{}")).toBe("data.json");
    expect(inferCodeFilename("unknown", "text")).toBe("snippet.txt");
  });
});

describe("skill pills", () => {
  it("renders skill links as pills", () => {
    const html = renderMarkdown("用 [nas-backup](/settings/memory#skill-nas-backup) 就行");
    expect(html).toContain('<a href="/settings/memory#skill-nas-backup" class="skill-pill">nas-backup</a>');
  });

  it("leaves other settings links and external links plain", () => {
    expect(renderMarkdown("[记忆](/settings/memory)")).not.toContain("skill-pill");
    expect(renderMarkdown("[模型](/settings/models#key)")).not.toContain("skill-pill");
    expect(renderMarkdown("[x](https://example.org/settings/memory#skill-x)")).not.toContain("skill-pill");
  });

  it("renders a reply's code under a list item as a code block inside that item", () => {
    const reply = "1. 先装依赖：\n   ```bash\n   pnpm install\n   ```\n2. 再改配置：\n\n    ```json\n    {\n\n      \"port\": 8080\n    }\n    ```\n\n3. 最后重启服务。";
    const html = splitBubbles(reply).map(renderMarkdown).join("");
    expect(html).not.toContain("```");
    expect(html.match(/class="code-block"/g)).toHaveLength(2);
    expect(html).toMatch(/<li>[\s\S]*?class="code-block"[\s\S]*?<\/li>/);
    // marked strips the list indentation, so the code does not start with stray spaces.
    expect(html).toMatch(/<code class="language-bash">(?:<span[^>]*>)?pnpm/);
    expect(html.match(/<ol/g)).toHaveLength(1);
  });

  it("keeps an ordered list's number when a top-level block splits it", () => {
    expect(renderMarkdown("3. 第三步")).toContain('<ol start="3">');
  });
});
