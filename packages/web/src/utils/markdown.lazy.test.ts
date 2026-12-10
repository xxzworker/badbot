import { beforeEach, describe, expect, it, vi } from "vitest";

const loads = vi.hoisted(() => ({ prism: 0, katex: 0 }));

vi.mock("./prismLanguages.js", async () => {
  loads.prism += 1;
  return vi.importActual<typeof import("./prismLanguages.js")>("./prismLanguages.js");
});

vi.mock("katex", async () => {
  loads.katex += 1;
  return vi.importActual<typeof import("katex")>("katex");
});

function waitForNotification(subscribe: (listener: () => void) => () => void): Promise<void> {
  return new Promise((resolve) => {
    const unsubscribe = subscribe(() => {
      unsubscribe();
      resolve();
    });
  });
}

describe("markdown lazy feature loading", () => {
  let renderMarkdown: typeof import("./markdown.js").renderMarkdown;
  let subscribeMarkdownFeatures: typeof import("./markdown.js").subscribeMarkdownFeatures;

  beforeEach(async () => {
    loads.prism = 0;
    loads.katex = 0;
    vi.resetModules();
    const markdown = await import("./markdown.js");
    ({ renderMarkdown, subscribeMarkdownFeatures } = markdown);
    // The parser itself is lazy too (main.tsx preloads it); these cases are about the optional bundles.
    markdown.preloadMarkdown();
    await vi.dynamicImportSettled();
  });

  it("shows escaped text until the parser lands, then asks bubbles to re-render", async () => {
    vi.resetModules();
    const fresh = await import("./markdown.js");
    const notified = waitForNotification(fresh.subscribeMarkdownFeatures);

    expect(fresh.renderMarkdown("**粗体** <img src=x onerror=alert(1)>")).toBe(
      "<p>**粗体** &lt;img src=x onerror=alert(1)&gt;</p>",
    );
    await notified;

    const html = fresh.renderMarkdown("**粗体** <img src=x onerror=alert(1)>");
    expect(html).toContain("<strong>粗体</strong>");
    expect(html).not.toContain("onerror");
  });

  it("loads prism without katex for a fenced code block with a language", async () => {
    const md = "```ts\nconst x: number = 1;\n```";
    const notified = waitForNotification(subscribeMarkdownFeatures);

    expect(renderMarkdown(md)).not.toContain('class="token');
    await notified;

    expect(loads.prism).toBe(1);
    expect(loads.katex).toBe(0);
    expect(renderMarkdown(md)).toContain('class="token keyword"');
  });

  it("does not load katex for currency ranges like $5 到 $10", async () => {
    let notified = false;
    const unsubscribe = subscribeMarkdownFeatures(() => {
      notified = true;
    });

    const html = renderMarkdown("价格 $5 到 $10");
    await vi.dynamicImportSettled();
    unsubscribe();

    expect(html).toContain("$5 到 $10");
    expect(loads.katex).toBe(0);
    expect(loads.prism).toBe(0);
    expect(notified).toBe(false);
  });

  it("loads katex and notifies listeners when rendering math", async () => {
    const md = "$$x^2$$";
    const notified = waitForNotification(subscribeMarkdownFeatures);

    expect(renderMarkdown(md)).toContain("katex-pending");
    await notified;

    expect(loads.katex).toBe(1);
    expect(loads.prism).toBe(0);
    expect(renderMarkdown(md)).toContain('class="katex-display"');
  });

  it("does not load prism or katex for an untagged code fence", async () => {
    let notified = false;
    const unsubscribe = subscribeMarkdownFeatures(() => {
      notified = true;
    });

    const html = renderMarkdown("```\nplain text\n```");
    await vi.dynamicImportSettled();
    unsubscribe();

    expect(html).toContain("plain text");
    expect(loads.prism).toBe(0);
    expect(loads.katex).toBe(0);
    expect(notified).toBe(false);
  });
});
