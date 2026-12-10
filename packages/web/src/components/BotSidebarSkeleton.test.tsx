// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRoot, type Root } from "react-dom/client";

import { BotSidebarSkeleton } from "./BotSidebarSkeleton.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

describe("chat list skeleton", () => {
  it("announces a loading list instead of an empty one and draws three row placeholders", () => {
    act(() => root.render(<BotSidebarSkeleton />));

    const status = document.querySelector(".rail-skeleton");
    expect(status?.getAttribute("role")).toBe("status");
    expect(status?.getAttribute("aria-busy")).toBe("true");
    expect(status?.getAttribute("aria-label")).toBe("正在加载对话列表");
    expect(document.querySelectorAll(".rail-skeleton-row")).toHaveLength(3);
    expect(document.querySelector(".rail-empty")).toBeNull();
  });
});
