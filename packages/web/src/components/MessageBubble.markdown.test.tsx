// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
const markdown = vi.hoisted(() => ({ ready: false, notify: () => {}, real: false }));
vi.mock("../utils/markdown.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/markdown.js")>();
  return {
    ...actual,
    renderMarkdown: (text: string) => {
      if (markdown.real) return actual.renderMarkdown(text);
      return markdown.ready ? '<p><span class="math-ready">公式</span></p>' : `<p>${text}</p>`;
    },
    subscribeMarkdownFeatures: (notify: () => void) => {
      if (markdown.real) return actual.subscribeMarkdownFeatures(notify);
      markdown.notify = notify;
      return () => {};
    },
  };
});
import { MessageBubble } from "./MessageBubble.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
it.each(["user", "assistant"] as const)("refreshes %s markdown when lazy features finish loading", (role) => {
  markdown.ready = false;
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    act(() => root.render(<MessageBubble message={{ id: "m", botId: "b", role, text: "$x$", createdAt: 1 }} tools={[]} isStreaming={false} onOpenLightbox={() => {}} />));
    expect(host.querySelector(".math-ready")).toBeNull();
    act(() => { markdown.ready = true; markdown.notify(); });
    expect(host.querySelector(".math-ready")).not.toBeNull();
  } finally { act(() => root.unmount()); host.remove(); }
});

vi.mock("../api/index.js", () => ({ api: {
  getSkills: async () => ({ skills: [{ name: "math", description: "数学", path: "math/SKILL.md", updatedAt: 1 }] }),
  getSkill: async () => ({ body: "$x$" }),
} }));
import { DocumentModal } from "./DocumentModal.js";
import { SkillsSection } from "./SkillsSection.js";

it.each(["document", "skill"] as const)("refreshes %s markdown when lazy features finish loading", async (hostKind) => {
  markdown.ready = false;
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  vi.stubGlobal("fetch", async () => ({ ok: true, text: async () => "$x$" }));
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value(this: HTMLDialogElement) { this.open = true; } });
  try {
    await act(async () => root.render(hostKind === "document"
      ? <DocumentModal open attachment={{ kind: "file", name: "math.md", url: "/media/math.md" }} onClose={() => {}} />
      : <SkillsSection />));
    if (hostKind === "skill") await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="查看技能 math"]')!.click());
    expect(host.querySelector(".markdown-body")?.textContent).toContain("$x$");
    act(() => { markdown.ready = true; markdown.notify(); });
    expect(host.querySelector(".math-ready")).not.toBeNull();
  } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it("toggles long code blocks in chat bubbles, keeps full copy, and marks streaming", async () => {
  const lines31 = Array.from({ length: 31 }, (_, i) => `const n${i + 1} = ${i + 1};`).join("\n");
  const md = `\`\`\`ts\n${lines31}\n\`\`\``;
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  markdown.real = true;
  await (await vi.importActual<typeof import("../utils/markdown.js")>("../utils/markdown.js")).ensureMarkdownFeatures();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() => root.render(
      <MessageBubble message={{ id: "m-stream", botId: "b", role: "assistant", text: md, createdAt: 1 }} tools={[]} isStreaming={true} onOpenLightbox={() => {}} />
    ));
    expect(host.querySelector(".assistant-message-container")?.classList.contains("is-streaming")).toBe(true);

    act(() => root.render(
      <MessageBubble message={{ id: "m-fold", botId: "b", role: "assistant", text: md, createdAt: 1 }} tools={[]} isStreaming={false} onOpenLightbox={() => {}} />
    ));
    expect(host.querySelector(".assistant-message-container")?.classList.contains("is-streaming")).toBe(false);

    const block = host.querySelector(".code-block");
    const expandBtn = host.querySelector<HTMLButtonElement>(".code-expand-btn");
    const copyBtn = host.querySelector<HTMLButtonElement>(".code-copy-btn");
    expect(block?.classList.contains("is-long")).toBe(true);
    expect(block?.classList.contains("is-open")).toBe(false);
    expect(expandBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(expandBtn?.textContent).toBe("展开全部 31 行");

    act(() => expandBtn!.click());
    expect(block?.classList.contains("is-open")).toBe(true);
    expect(expandBtn?.getAttribute("aria-expanded")).toBe("true");
    expect(expandBtn?.textContent).toBe("收起");

    act(() => expandBtn!.click());
    expect(block?.classList.contains("is-open")).toBe(false);
    expect(expandBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(expandBtn?.textContent).toBe("展开全部 31 行");

    await act(async () => {
      copyBtn!.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith(lines31);
  } finally {
    markdown.real = false;
    act(() => root.unmount());
    host.remove();
  }
});
