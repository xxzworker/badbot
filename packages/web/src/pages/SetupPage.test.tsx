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

  it("tells a visitor away from the server how to set the password instead", () => {
    const markup = renderToStaticMarkup(<SetupPage setupAllowedHere={false} />);

    expect(markup).not.toContain("<form");
    const text = markup.replace(/<[^>]+>/g, "");
    expect(text).toContain("docker compose exec pibot node packages/server/dist/admin.js set-password");
    expect(text).toContain("pnpm admin set-password");
    expect(markup).toContain("ssh -L 8787:127.0.0.1:8787");
    expect(markup).toContain("http://127.0.0.1:8787/setup");
  });
});
