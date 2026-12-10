// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";

vi.mock("../api/index.js", () => ({
  api: { search: () => Promise.resolve({ hits: [], total: 0 }) },
}));

import { SearchPalette } from "./SearchPalette.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let opener: HTMLButtonElement;
const onClose = vi.fn();

beforeEach(() => {
  onClose.mockClear();
  // jsdom lays nothing out, so the "is it drawn" check would drop every control.
  Element.prototype.getClientRects = () => [{ width: 10, height: 10 } as DOMRect] as unknown as DOMRectList;
  Element.prototype.scrollIntoView = vi.fn();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  // The palette is a sibling of the app it covers, exactly as App renders it.
  opener = document.createElement("button");
  opener.textContent = "搜索 (⌘K)";
  document.body.appendChild(opener);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  opener.remove();
});

function render(open: boolean): void {
  act(() => {
    root.render(
      <>
        <button type="button">侧边栏</button>
        <SearchPalette
          open={open}
          onClose={onClose}
          bots={[]}
          rooms={[]}
          activeBotId={null}
          onSelectMessage={vi.fn()}
        />
      </>,
    );
  });
}

describe("search palette", () => {
  it("is a modal dialog that marks the page behind it inert and focuses its input", () => {
    render(true);

    const backdrop = document.querySelector(".search-palette-backdrop");
    expect(backdrop?.getAttribute("role")).toBe("dialog");
    expect(backdrop?.getAttribute("aria-modal")).toBe("true");
    expect(container.querySelector("button")?.hasAttribute("inert")).toBe(true);
    expect(document.activeElement?.className).toBe("search-palette-input");
  });

  it("keeps Tab inside the palette and wraps at both ends", () => {
    render(true);
    const modal = container.querySelector<HTMLElement>(".search-palette-modal");
    const focusable = Array.from(modal?.querySelectorAll<HTMLElement>("button, input") ?? []);
    expect(focusable.length).toBeGreaterThan(1);
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;

    last.focus();
    act(() => {
      last.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(first);

    act(() => {
      first.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true })
      );
    });
    expect(document.activeElement).toBe(last);
  });

  it("gives focus and the background back when it closes", () => {
    opener.focus();
    render(true);
    expect(document.activeElement?.className).toBe("search-palette-input");

    render(false);
    expect(document.activeElement).toBe(opener);
    expect(container.querySelector("button")?.hasAttribute("inert")).toBe(false);
  });

  it("closes on Escape", () => {
    render(true);
    const input = document.querySelector(".search-palette-input");
    act(() => {
      input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders bot list immediately with preview and allows selection via click or enter", () => {
    const mockOnSelectMessage = vi.fn();
    const mockBots = [
      { id: "assistant", name: "代码助手", avatar: "🤖", state: "idle" as const, activeJobs: 0 },
      { id: "writer", name: "写作顾问", avatar: "✍️", state: "idle" as const, activeJobs: 0 },
    ];
    const lastMessages = {
      assistant: { text: "你好，请问有什么代码问题？" },
    };

    act(() => {
      root.render(
        <SearchPalette
          open={true}
          onClose={onClose}
          bots={mockBots}
          rooms={[]}
          activeBotId={null}
          lastMessages={lastMessages}
          onSelectMessage={mockOnSelectMessage}
        />,
      );
    });

    const botHeader = document.querySelector(".search-section-header");
    expect(botHeader?.textContent).toBe("助手");

    const titles = Array.from(document.querySelectorAll(".search-target-title")).map((el) => el.textContent);
    expect(titles).toContain("代码助手");
    expect(titles).toContain("写作顾问");

    const subtitles = Array.from(document.querySelectorAll(".search-target-subtitle")).map((el) => el.textContent);
    expect(subtitles).toContain("你好，请问有什么代码问题？");

    // Click on the first bot
    const firstBotItem = document.querySelectorAll(".search-target-item")[0] as HTMLElement;
    act(() => {
      firstBotItem.click();
    });
    expect(mockOnSelectMessage).toHaveBeenCalledWith("assistant");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("allows keyboard navigation (ArrowDown + Enter) to select a bot", () => {
    const mockOnSelectMessage = vi.fn();
    const mockBots = [
      { id: "b1", name: "Bot One", avatar: "🤖", state: "idle" as const, activeJobs: 0 },
      { id: "b2", name: "Bot Two", avatar: "🚀", state: "idle" as const, activeJobs: 0 },
    ];

    act(() => {
      root.render(
        <SearchPalette
          open={true}
          onClose={onClose}
          bots={mockBots}
          rooms={[]}
          activeBotId={null}
          onSelectMessage={mockOnSelectMessage}
        />,
      );
    });

    const modal = document.querySelector(".search-palette-modal") as HTMLElement;

    // Arrow down to highlight second bot
    act(() => {
      modal.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });

    // Enter to select
    act(() => {
      modal.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });

    expect(mockOnSelectMessage).toHaveBeenCalledWith("b2");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("filters items and shows settings when query matches", () => {
    const mockOnNavigateSettings = vi.fn();
    const mockBots = [
      { id: "assistant", name: "代码助手", avatar: "🤖", state: "idle" as const, activeJobs: 0 },
    ];

    act(() => {
      root.render(
        <SearchPalette
          open={true}
          onClose={onClose}
          bots={mockBots}
          rooms={[]}
          activeBotId={null}
          onSelectMessage={vi.fn()}
          onNavigateSettings={mockOnNavigateSettings}
        />,
      );
    });

    const input = document.querySelector(".search-palette-input") as HTMLInputElement;

    // Type "通用设置"
    act(() => {
      const tracker = (input as unknown as { _valueTracker?: { setValue: (v: string) => void } })._valueTracker;
      tracker?.setValue("");
      const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      nativeInputValueSetter?.call(input, "通用设置");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // Setting category header should appear
    const settingHeader = Array.from(document.querySelectorAll(".search-section-header")).find(
      (el) => el.textContent === "设置"
    );
    expect(settingHeader).toBeDefined();

    const settingItem = document.querySelector(".search-target-item") as HTMLElement;
    act(() => {
      settingItem.click();
    });

    expect(mockOnNavigateSettings).toHaveBeenCalledWith("/settings/general");
    expect(onClose).toHaveBeenCalled();
  });

  it("hides bots and settings when opened scoped, and drops scope via close button or Backspace on empty input", () => {
    const mockBots = [
      { id: "main", name: "管家", avatar: "🤖", state: "idle" as const, activeJobs: 0 },
    ];
    const renderScoped = () => {
      act(() => {
        root.render(
          <SearchPalette
            open={true}
            scope="bot:main"
            onClose={onClose}
            bots={mockBots}
            rooms={[]}
            activeBotId="main"
            onSelectMessage={vi.fn()}
            onNavigateSettings={vi.fn()}
          />,
        );
      });
    };

    renderScoped();

    const chip = document.querySelector(".search-scope-chip");
    expect(chip?.textContent).toContain("管家");
    const input = document.querySelector(".search-palette-input") as HTMLInputElement;
    expect(input.placeholder).toBe("搜索这段聊天…");
    expect(document.querySelectorAll(".search-section-header")).toHaveLength(0);
    expect(document.querySelector(".search-hint-box")).toBeNull();

    // Typing "设置" while scoped still omits settings and bots.
    act(() => {
      const tracker = (input as unknown as { _valueTracker?: { setValue: (v: string) => void } })._valueTracker;
      tracker?.setValue("");
      const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      nativeInputValueSetter?.call(input, "设置");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(Array.from(document.querySelectorAll(".search-section-header")).map((el) => el.textContent)).toEqual([]);

    // Backspace when input is non-empty keeps the scope chip.
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
    });
    expect(document.querySelector(".search-scope-chip")).not.toBeNull();

    // Clicking × removes the chip and switches back to global search.
    const clearScopeBtn = document.querySelector<HTMLButtonElement>('button[aria-label="改为搜索全部"]');
    expect(clearScopeBtn).not.toBeNull();
    act(() => {
      clearScopeBtn?.click();
    });
    expect(document.querySelector(".search-scope-chip")).toBeNull();
    expect(input.placeholder).toBe("搜索助手、聊天、设置…");
    expect(Array.from(document.querySelectorAll(".search-section-header")).map((el) => el.textContent)).toContain("设置");

    // Re-open scoped and drop scope with Backspace on empty input.
    act(() => {
      root.render(
        <SearchPalette
          open={false}
          scope="bot:main"
          onClose={onClose}
          bots={mockBots}
          rooms={[]}
          activeBotId="main"
          onSelectMessage={vi.fn()}
        />,
      );
    });
    renderScoped();
    const scopedInput = document.querySelector(".search-palette-input") as HTMLInputElement;
    expect(document.querySelector(".search-scope-chip")).not.toBeNull();
    act(() => {
      scopedInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
    });
    expect(document.querySelector(".search-scope-chip")).toBeNull();
    expect(scopedInput.placeholder).toBe("搜索助手、聊天、设置…");
    expect(Array.from(document.querySelectorAll(".search-section-header")).map((el) => el.textContent)).toContain("助手");
  });
});
