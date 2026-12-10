// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { AskUserCard } from "./AskUserCard.js";
import type { AskItem } from "../types.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const item: AskItem = {
  askId: "ask-1",
  botId: "bot-1",
  question: "用哪个模型？",
  options: ["快的", "强的"],
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function mount(onRespond: (askId: string, answer: string) => Promise<void>): void {
  act(() => {
    root.render(<AskUserCard item={item} onRespond={onRespond} />);
  });
}

function optionButtons(): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll<HTMLButtonElement>(".ask-options .ui-btn"));
}

describe("AskUserCard picking", () => {
  it("keeps only the picked option once answered", async () => {
    const onRespond = vi.fn(async () => {});
    mount(onRespond);

    await act(async () => {
      optionButtons()[1]?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(onRespond).toHaveBeenCalledWith("ask-1", "强的");
    const text = container.textContent ?? "";
    expect(text).toContain("已选：强的");
    expect(text).not.toContain("快的");
    expect(optionButtons()).toHaveLength(0);
  });

  it("ignores a second pick once one answer is out", async () => {
    const onRespond = vi.fn(async () => {});
    mount(onRespond);

    await act(async () => {
      optionButtons()[0]?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    act(() => {
      optionButtons()[1]?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(onRespond).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("已选：快的");
  });
});
