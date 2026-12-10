import React from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { SetupPage } from "./SetupPage.js";

vi.mock("../auth/AuthContext.js", () => ({
  useAuth: () => ({ setup: vi.fn(), finishSetupFlow: vi.fn() }),
}));

vi.mock("../router/index.js", () => ({
  useNavigate: () => vi.fn(),
}));

describe("SetupPage", () => {
  it("states the product name once: the brand line, not the heading", () => {
    const markup = renderToStaticMarkup(<SetupPage setupAllowedHere />);

    expect(markup).toContain('<span class="auth-brand-mark"');
    expect(markup).toContain("<span>BadBot</span>");
    expect(markup).toContain("<h1>首次初始化</h1>");
    expect(markup).not.toContain("BadBot 首次初始化");
  });
});
