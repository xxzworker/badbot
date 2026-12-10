import React, { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import {
  DEFAULT_BRAND_DESCRIPTION,
  DEFAULT_BRAND_NAME,
  MIN_PASSWORD_LENGTH,
  type BrandingInfo,
} from "@pibot/protocol";
import { api } from "../api/index.js";

export const DEFAULT_BRANDING: BrandingInfo = {
  name: DEFAULT_BRAND_NAME,
  shortName: DEFAULT_BRAND_NAME,
  description: DEFAULT_BRAND_DESCRIPTION,
  minPasswordLength: MIN_PASSWORD_LENGTH,
  logos: {
    svg: "/icon.svg",
    icon192: "/icon-192.png",
    icon512: "/icon-512.png",
    maskable512: "/icon-maskable-512.png",
    appleTouchIcon: "/apple-touch-icon.png",
  },
};

function isBrandingInfo(value: unknown): value is BrandingInfo {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  const logos = rec["logos"];
  if (typeof logos !== "object" || logos === null || Array.isArray(logos)) return false;
  const logoRec = logos as Record<string, unknown>;
  return (
    typeof rec["name"] === "string" &&
    rec["name"].trim() !== "" &&
    typeof rec["shortName"] === "string" &&
    rec["shortName"].trim() !== "" &&
    typeof rec["description"] === "string" &&
    typeof rec["minPasswordLength"] === "number" &&
    Number.isInteger(rec["minPasswordLength"]) &&
    rec["minPasswordLength"] >= 1 &&
    typeof logoRec["svg"] === "string" &&
    typeof logoRec["icon192"] === "string" &&
    typeof logoRec["icon512"] === "string" &&
    typeof logoRec["maskable512"] === "string" &&
    typeof logoRec["appleTouchIcon"] === "string"
  );
}

/**
 * Reads the branding payload injected by the server into `<meta name="pibot-branding">`
 * so the very first render has the configured brand name, logo URLs and password policy
 * with zero flash. Falls back to DEFAULT_BRANDING in unit tests or Vite dev mode.
 */
export function readInitialBranding(): BrandingInfo {
  if (typeof document === "undefined") return DEFAULT_BRANDING;
  try {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="pibot-branding"]');
    const raw = meta?.content;
    if (!raw) return DEFAULT_BRANDING;
    const parsed: unknown = JSON.parse(raw);
    return isBrandingInfo(parsed) ? parsed : DEFAULT_BRANDING;
  } catch {
    return DEFAULT_BRANDING;
  }
}

function syncDocumentBranding(branding: BrandingInfo): void {
  if (typeof document === "undefined") return;
  const iconLink = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (iconLink && iconLink.getAttribute("href") !== branding.logos.svg) {
    iconLink.setAttribute("href", branding.logos.svg);
  }
  const appleLink = document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]');
  if (appleLink && appleLink.getAttribute("href") !== branding.logos.appleTouchIcon) {
    appleLink.setAttribute("href", branding.logos.appleTouchIcon);
  }
  if (document.title === "" || document.title === DEFAULT_BRAND_NAME) {
    document.title = branding.name;
  }
}

const BrandingContext = createContext<BrandingInfo>(DEFAULT_BRANDING);

export function useBranding(): BrandingInfo {
  return useContext(BrandingContext);
}

export const BrandingProvider: React.FC<{ children: ReactNode; initial?: BrandingInfo }> = ({
  children,
  initial,
}) => {
  const [branding, setBranding] = useState<BrandingInfo>(() => initial ?? readInitialBranding());

  useEffect(() => {
    syncDocumentBranding(branding);
  }, [branding]);

  useEffect(() => {
    if (initial !== undefined || typeof api.getBranding !== "function") return;
    let active = true;
    void api
      .getBranding()
      .then((fetched) => {
        if (active && isBrandingInfo(fetched)) {
          setBranding(fetched);
        }
      })
      .catch(() => {
        // Keep the server-injected or default branding when offline or in dev scenarios.
      });
    return () => {
      active = false;
    };
  }, [initial]);

  return <BrandingContext.Provider value={branding}>{children}</BrandingContext.Provider>;
};
