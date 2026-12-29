import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ServiceIcon, showItsPicture } from "../components/ServiceIcon";
import { ENGINE_META } from "./engines";
import type { ServiceIconKind } from "./service-icon";

const ICONS: [ServiceIconKind, string][] = [
  ["postgres", "PostgreSQL"],
  ["mysql", "MySQL"],
  ["mariadb", "MariaDB"],
  ["mongo", "MongoDB"],
  ["redis", "Redis"],
  ["nginx", "NGINX"],
  ["node", "Node.js"],
  ["python", "Python"],
  ["traefik", "Traefik"],
  ["whoami", "whoami"],
  ["github", "GitHub"],
  ["compose", "Compose stack"],
  ["database", "Database"],
  ["application", "Application"],
];

function render(icon: ServiceIconKind, accent = "#a06bff") {
  return renderToStaticMarkup(createElement(ServiceIcon, { icon, accent }));
}

function rgb(hex: string): number[] {
  return [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16));
}

function luminance(channels: number[]): number {
  const linear = channels.map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}

/** The luminance of a color whose lightness in OKLCH is changed, as the browser does it. */
function luminanceAt(channels: number[], lightness: number): number {
  const [r, g, b] = channels.map((channel) => { const v = channel / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const [L, M, S] = [0.3963377774 * a + 0.2158037573 * bb, -0.1055613458 * a - 0.0638541728 * bb, -0.0894841775 * a - 1.291485548 * bb].map((part) => (lightness + part) ** 3);
  const linear = [4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S, -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S, -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S]
    .map((channel) => Math.min(1, Math.max(0, channel)));
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}

describe("ServiceIcon", () => {
  it.each(ICONS)("prefers an exact catalog match over the %s badge", (icon) => {
    const markup = renderToStaticMarkup(createElement(ServiceIcon, {
      icon,
      logo: "https://catalog.example/supabase.svg",
      logoLabel: "Supabase",
      accent: "#a06bff",
    }));
    expect(markup).toContain('<img src="https://catalog.example/supabase.svg"');
    expect(markup).toContain('alt="Supabase logo"');
    expect(markup).toContain('title="Supabase logo"');
    expect(markup).not.toContain("<svg");
  });

  it.each(ICONS)("renders an accessible local SVG for %s", (icon, label) => {
    const markup = render(icon);
    expect(markup).toMatch(/<svg\b[^>]*role="img"/);
    expect(markup).toContain(`aria-label="${label}"`);
    expect(markup).toContain(`<title>${label}</title>`);
    expect(markup).not.toContain('aria-hidden="true"');
    expect(markup).not.toMatch(/<(?:img|image)\b|(?:href|src)=|url\(/);
  });

  it("shows the picture of a wide logo, and a square one whole", () => {
    const image = { naturalWidth: 300, naturalHeight: 100, style: {} } as HTMLImageElement;
    showItsPicture({ currentTarget: image });
    expect(image.style).toMatchObject({ objectFit: "cover", objectPosition: "left" });
    showItsPicture({ currentTarget: Object.assign(image, { naturalWidth: 100 }) });
    expect(image.style).toMatchObject({ objectFit: "", objectPosition: "" });
  });

  it.each([
    ["canvas node", undefined, undefined, "size-9", "rounded-lg"],
    ["service card", "size-10", undefined, "size-10", "rounded-lg"],
    ["drawer header", "size-11", "rounded-xl", "size-11", "rounded-xl"],
  ])("preserves the %s wrapper dimensions", (_surface, size, rounded, expectedSize, expectedRounded) => {
    const markup = renderToStaticMarkup(createElement(ServiceIcon, {
      icon: "nginx",
      accent: "#a06bff",
      size,
      rounded,
    }));
    const wrapperClass = /^<div class="([^"]+)"/.exec(markup)?.[1].split(" ");
    expect(wrapperClass).toContain(expectedSize);
    expect(wrapperClass).toContain(expectedRounded);
    expect(wrapperClass).toContain("shrink-0");
  });

  it.each([
    ["application", "lucide-box"],
    ["database", "lucide-database"],
    ["compose", "lucide-layers"],
  ] as const)("retains the existing generic glyph for %s", (icon, glyphClass) => {
    expect(render(icon)).toContain(glyphClass);
  });

  it.each(ICONS.flatMap(([icon]) => [[icon, "dark"], [icon, "light"]] as const))("keeps %s legible on the %s theme's tinted surfaces", (icon, theme) => {
    const surface = rgb(theme === "dark" ? "#16161f" : "#f4f3f8");
    const accents = ["#a06bff", "#2dd4bf", ...Object.values(ENGINE_META).map((engine) => engine.accent)];
    for (const accent of accents) {
      const markup = render(icon, accent);
      const [, from, lightness, color] = /(?:;|")color:light-dark\(oklch\(from (#[a-f0-9]{6}) ([\d.]+) c h\), (#[a-f0-9]{6})\)/i.exec(markup) ?? [];
      expect(color).toBeDefined();
      expect(from).toBe(color);
      expect(markup).toContain(`background-color:color-mix(in srgb, ${accent} 10%, transparent)`);
      const alpha = 0.1;
      const background = rgb(accent).map((channel, index) => channel * alpha + surface[index] * (1 - alpha));
      const foregroundLuminance = theme === "dark" ? luminance(rgb(color)) : luminanceAt(rgb(color), Number(lightness));
      const backgroundLuminance = luminance(background);
      const contrast = (Math.max(foregroundLuminance, backgroundLuminance) + 0.05)
        / (Math.min(foregroundLuminance, backgroundLuminance) + 0.05);
      const minimum = markup.includes("<text") ? 4.5 : 3;
      expect(contrast, `${icon} on ${accent} tint`).toBeGreaterThanOrEqual(minimum);
    }
  });
});
