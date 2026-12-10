import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SecretRequestCard } from "./SecretRequestCard.js";

describe("SecretRequestCard", () => {
  it("renders a masked input and never renders its value", () => {
    const html = renderToStaticMarkup(
      <SecretRequestCard
        item={{ secretId: "s1", botId: "main", keyName: "API_KEY", reason: "测试用途" }}
        onRespond={vi.fn()}
      />,
    );
    expect(html).toContain('type="password"');
    expect(html).toContain("API_KEY");
    expect(html).not.toContain("fake-secret");
  });

  it("titles the card with the key name and keeps a generic label out of the way", () => {
    const html = renderToStaticMarkup(
      <SecretRequestCard
        item={{ secretId: "s1", botId: "main", keyName: "API_KEY", reason: "测试用途" }}
        onRespond={vi.fn()}
      />,
    );
    expect(html).toContain('<p class="secret-request-title">API_KEY</p>');
    expect(html).toContain('<p class="secret-request-reason">测试用途</p>');
    expect(html).not.toContain("需要一个密钥");
    // The title already names the key; repeating it in the placeholder only got it cut off.
    expect(html).toContain('placeholder="粘贴到这里"');
    expect(html).toContain('aria-label="API_KEY"');
    expect(html).toContain(">保存</span>");
    expect(html).not.toContain("保存密钥");
  });

  it("says a saved key needs nothing more, with no input left on the card", () => {
    const html = renderToStaticMarkup(
      <SecretRequestCard
        item={{ secretId: "s1", botId: "main", keyName: "API_KEY", decision: "provided" }}
        onRespond={vi.fn()}
      />,
    );
    expect(html).toContain("已保存，无需再填");
    expect(html).not.toContain("<input");
  });
});
