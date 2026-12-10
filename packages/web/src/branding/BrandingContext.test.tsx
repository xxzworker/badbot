import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BrandingProvider, DEFAULT_BRANDING, useBranding } from "./BrandingContext.js";

const BrandProbe: React.FC = () => {
  const b = useBranding();
  return (
    <div>
      <span>{b.name}</span>
      <span>{b.shortName}</span>
      <span>{b.minPasswordLength}</span>
      <img src={b.logos.svg} alt="" />
    </div>
  );
};

describe("BrandingContext", () => {
  it("falls back to BadBot defaults without a provider", () => {
    const html = renderToStaticMarkup(<BrandProbe />);
    expect(html).toContain("<span>BadBot</span>");
    expect(html).toContain("<span>10</span>");
    expect(html).toContain('src="/icon.svg"');
  });

  it("provides custom branding values when configured", () => {
    const html = renderToStaticMarkup(
      <BrandingProvider
        initial={{
          ...DEFAULT_BRANDING,
          name: "hawbot",
          shortName: "haw",
          minPasswordLength: 8,
          logos: { ...DEFAULT_BRANDING.logos, svg: "/api/v1/branding/icon.svg?v=abc123" },
        }}
      >
        <BrandProbe />
      </BrandingProvider>,
    );
    expect(html).toContain("<span>hawbot</span>");
    expect(html).toContain("<span>haw</span>");
    expect(html).toContain("<span>8</span>");
    expect(html).toContain('src="/api/v1/branding/icon.svg?v=abc123"');
  });
});
