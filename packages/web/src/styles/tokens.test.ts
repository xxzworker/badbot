import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// WCAG 2.1 relative luminance
function sRGBtoLin(c: number): number {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function relLuminance(r: number, g: number, b: number): number {
  return 0.2126 * sRGBtoLin(r) + 0.7152 * sRGBtoLin(g) + 0.0722 * sRGBtoLin(b);
}

type RGB = [number, number, number];

function contrast(rgb1: RGB, rgb2: RGB): number {
  const l1 = relLuminance(...rgb1);
  const l2 = relLuminance(...rgb2);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/** An opaque-ish colour laid over a surface, the way the browser composites rgba() tokens. */
function over(fg: RGB, alpha: number, bg: RGB): RGB {
  return [
    Math.round(fg[0] * alpha + bg[0] * (1 - alpha)),
    Math.round(fg[1] * alpha + bg[1] * (1 - alpha)),
    Math.round(fg[2] * alpha + bg[2] * (1 - alpha)),
  ];
}

function hex(value: string): RGB {
  return [
    parseInt(value.slice(1, 3), 16),
    parseInt(value.slice(3, 5), 16),
    parseInt(value.slice(5, 7), 16),
  ];
}

/** color-mix(in srgb, colour N%, #000): the same channel scaling Chrome applies. */
function mixBlack(color: RGB, share: number): RGB {
  return color.map((channel) => Math.round(channel * share)) as RGB;
}

const WHITE: RGB = [255, 255, 255];

const SURFACE_KEYS = ["surface", "rail", "sunken", "raised", "assistantBubble"] as const;
type SurfaceKey = (typeof SURFACE_KEYS)[number];
type SurfaceSet = Record<SurfaceKey, string>;

const LIGHT_SURFACES: SurfaceSet = {
  surface: "#ffffff",
  rail: "#ffffff",
  sunken: "#f4f4f5",
  raised: "#ffffff",
  assistantBubble: "#ffffff",
};

// Both dark palettes in tokens.css: the explicit data-theme one and the prefers-color-scheme first
// paint one. They share accents, inks and fills but not surfaces.
const DARK_PALETTES: { name: string; surfaces: SurfaceSet }[] = [
  {
    name: "data-theme=dark",
    surfaces: {
      surface: "#212d3b",
      rail: "#151e27",
      sunken: "#18222d",
      raised: "#2e3c4d",
      assistantBubble: "#1d2733",
    },
  },
  {
    name: "prefers-color-scheme: dark",
    surfaces: {
      surface: "#1e1e1e",
      rail: "#121212",
      sunken: "#181818",
      raised: "#2a2a2a",
      assistantBubble: "#242424",
    },
  },
];

/**
 * --accent-fill is the fill of a control with a white label (Button variant="primary", the send disc,
 * the unread badge) and of the selected conversation row, whose preview and time are white at 86–92%.
 * Light fills are the preset's --accent-ink verbatim; dark fills are the accent darkened by
 * --accent-fill-mix. Values mirror tokens.css; keep them in sync.
 */
interface FillPreset {
  name: string;
  fill: string;
}

const LIGHT_FILLS: FillPreset[] = [
  { name: "default/blue", fill: "#0b63c5" },
  { name: "purple", fill: "#6d28d9" },
  { name: "green", fill: "#046a4d" },
  { name: "orange", fill: "#ab390b" },
  { name: "rose", fill: "#be123c" },
];

interface DarkFillPreset {
  name: string;
  /** data-theme=dark accent, and the media-query accent when the two differ. */
  accent: string;
  mediaAccent?: string;
  fillMix: number;
}

const DARK_FILLS: DarkFillPreset[] = [
  { name: "default", accent: "#3390ec", mediaAccent: "#1680f3", fillMix: 0.62 },
  { name: "blue", accent: "#1680f3", fillMix: 0.62 },
  { name: "purple", accent: "#a78bfa", fillMix: 0.62 },
  { name: "green", accent: "#34d399", fillMix: 0.54 },
  { name: "orange", accent: "#fb923c", fillMix: 0.58 },
  { name: "rose", accent: "#fb7185", fillMix: 0.62 },
];

/** --accent-ink with its --accent-soft tint, per preset and palette. */
interface InkPreset {
  name: string;
  ink: string;
  soft: [number, number, number, number];
}

const LIGHT_INKS: InkPreset[] = [
  { name: "default/blue", ink: "#0b63c5", soft: [22, 128, 243, 0.1] },
  { name: "purple", ink: "#6d28d9", soft: [139, 92, 246, 0.12] },
  { name: "green", ink: "#046a4d", soft: [16, 185, 129, 0.12] },
  { name: "orange", ink: "#ab390b", soft: [249, 115, 22, 0.12] },
  { name: "rose", ink: "#be123c", soft: [244, 63, 94, 0.12] },
];

const DARK_INKS: InkPreset[] = [
  { name: "default/blue", ink: "#7ab0f8", soft: [22, 128, 243, 0.18] },
  { name: "purple", ink: "#c4b5fd", soft: [167, 139, 250, 0.18] },
  { name: "green", ink: "#6ee7b7", soft: [52, 211, 153, 0.18] },
  { name: "orange", ink: "#fdba74", soft: [251, 146, 60, 0.18] },
  { name: "rose", ink: "#fda4af", soft: [244, 63, 94, 0.18] },
];

describe("WCAG color contrast audit", () => {
  it("satisfies >= 4.5:1 text contrast for all status inks on soft backgrounds and surfaces in light mode", () => {
    const surface: RGB = [255, 255, 255];
    const successInk: RGB = [15, 123, 67]; // #0f7b43
    const successSoft: RGB = [232, 247, 238]; // #e8f7ee
    const warningInk: RGB = [151, 73, 0]; // #974900
    const warningSoft: RGB = [253, 245, 230]; // #fdf5e6
    const dangerInk: RGB = [205, 40, 52]; // #cd2834
    const dangerSoft = over([251, 43, 62], 0.09, surface);
    const infoInk: RGB = [11, 99, 197]; // #0b63c5
    const infoSoft: RGB = [234, 243, 254]; // #eaf3fe
    const faint = over([28, 28, 28], 0.62, surface);

    // Green badge / success text
    expect(contrast(successInk, successSoft)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(successInk, surface)).toBeGreaterThanOrEqual(4.5);

    // Amber / warning text
    expect(contrast(warningInk, warningSoft)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(warningInk, surface)).toBeGreaterThanOrEqual(4.5);

    // Red / danger text
    expect(contrast(dangerInk, dangerSoft)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(dangerInk, surface)).toBeGreaterThanOrEqual(4.5);

    // Blue / info text
    expect(contrast(infoInk, infoSoft)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(infoInk, surface)).toBeGreaterThanOrEqual(4.5);

    // Faint text
    expect(contrast(faint, surface)).toBeGreaterThanOrEqual(4.5);
  });

  it("satisfies >= 4.5:1 text contrast in both dark palettes", () => {
    const successInk: RGB = [52, 211, 153]; // #34d399
    const warningInk: RGB = [251, 191, 36]; // #fbbf24
    const infoInk: RGB = [122, 176, 248]; // #7ab0f8
    const faint = [255, 255, 255] as RGB;

    for (const palette of DARK_PALETTES) {
      const surface = hex(palette.surfaces.surface);
      const successSoft = over([20, 193, 111], 0.15, surface);
      const warningSoft = over([245, 147, 18], 0.15, surface);
      const infoSoft = over([22, 128, 243], 0.18, surface);

      expect(contrast(successInk, successSoft), `${palette.name} success`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(successInk, surface), `${palette.name} success`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(warningInk, warningSoft), `${palette.name} warning`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(warningInk, surface), `${palette.name} warning`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(infoInk, infoSoft), `${palette.name} info`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(infoInk, surface), `${palette.name} info`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(over(faint, 0.5, surface), surface), `${palette.name} faint`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps a white label and the selected row's secondary text above 4.5:1 on every accent fill", () => {
    for (const preset of LIGHT_FILLS) {
      const fill = hex(preset.fill);
      expect(contrast(WHITE, fill), `light ${preset.name} label`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(over(WHITE, 0.92, fill), fill), `light ${preset.name} 92% white`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(over(WHITE, 0.86, fill), fill), `light ${preset.name} 86% white`).toBeGreaterThanOrEqual(4.5);
    }

    for (const preset of DARK_FILLS) {
      for (const accent of [preset.accent, preset.mediaAccent ?? preset.accent]) {
        const fill = mixBlack(hex(accent), preset.fillMix);
        const label = `dark ${preset.name} (${accent})`;
        expect(contrast(WHITE, fill), `${label} label`).toBeGreaterThanOrEqual(4.5);
        expect(contrast(over(WHITE, 0.92, fill), fill), `${label} 92% white`).toBeGreaterThanOrEqual(4.5);
        expect(contrast(over(WHITE, 0.86, fill), fill), `${label} 86% white`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("keeps accent text (links, captions, badges) above 4.5:1 on every surface and accent tint", () => {
    for (const preset of LIGHT_INKS) {
      const ink = hex(preset.ink);
      for (const name of SURFACE_KEYS) {
        expect(contrast(ink, hex(LIGHT_SURFACES[name])), `light ${preset.name} on ${name}`).toBeGreaterThanOrEqual(4.5);
      }
      const soft = over([preset.soft[0], preset.soft[1], preset.soft[2]], preset.soft[3], hex(LIGHT_SURFACES.surface));
      expect(contrast(ink, soft), `light ${preset.name} on its tint`).toBeGreaterThanOrEqual(4.5);
    }

    for (const palette of DARK_PALETTES) {
      for (const preset of DARK_INKS) {
        const ink = hex(preset.ink);
        for (const name of SURFACE_KEYS) {
          expect(
            contrast(ink, hex(palette.surfaces[name])),
            `${palette.name} ${preset.name} on ${name}`
          ).toBeGreaterThanOrEqual(4.5);
        }
        const soft = over(
          [preset.soft[0], preset.soft[1], preset.soft[2]],
          preset.soft[3],
          hex(palette.surfaces.surface)
        );
        expect(contrast(ink, soft), `${palette.name} ${preset.name} on its tint`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("keeps red text above 4.5:1 and a white label on a red fill above 4.5:1 in both themes", () => {
    // Light: one red serves text and fill.
    const lightDanger = hex("#cd2834");
    for (const name of SURFACE_KEYS) {
      expect(contrast(lightDanger, hex(LIGHT_SURFACES[name])), `light danger on ${name}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(
      contrast(lightDanger, over([251, 43, 62], 0.09, hex(LIGHT_SURFACES.surface))),
      "light danger on its tint"
    ).toBeGreaterThanOrEqual(4.5);
    expect(contrast(WHITE, lightDanger), "light white on the danger fill").toBeGreaterThanOrEqual(4.5);

    // Dark: --danger is the text red, --danger-fill the deep red under a white label.
    const darkDanger = hex("#ff7d8a");
    const darkDangerFill = hex("#c81e2e");
    for (const palette of DARK_PALETTES) {
      for (const name of SURFACE_KEYS) {
        expect(
          contrast(darkDanger, hex(palette.surfaces[name])),
          `${palette.name} danger on ${name}`
        ).toBeGreaterThanOrEqual(4.5);
      }
      expect(
        contrast(darkDanger, over([251, 43, 62], 0.18, hex(palette.surfaces.surface))),
        `${palette.name} danger on its tint`
      ).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(WHITE, darkDangerFill), "dark white on the danger fill").toBeGreaterThanOrEqual(4.5);
  });

  it("wires ::selection to high-contrast selection tokens instead of --selected", () => {
    const baseCss = readFileSync(new URL("./base.css", import.meta.url), "utf8");
    const tokensCss = readFileSync(new URL("./tokens.css", import.meta.url), "utf8");
    expect(baseCss).toMatch(/::selection\s*\{\s*background:\s*var\(--selection-bg\);\s*color:\s*var\(--selection-ink\);\s*\}/);
    expect(tokensCss).toContain("--selection-bg: var(--accent-fill);");
    expect(tokensCss).toContain("--selection-ink: #ffffff;");
    expect(tokensCss).toContain("--selection-on-fill-bg: #ffffff;");
    expect(tokensCss).toContain("--selection-on-fill-ink: #1c1c1c;");
    expect(contrast(hex("#1c1c1c"), WHITE)).toBeGreaterThanOrEqual(4.5);
  });
});
