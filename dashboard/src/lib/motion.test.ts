import { readFileSync } from "node:fs";
import { createElement, useContext } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MotionConfigContext } from "framer-motion";
import { describe, expect, it } from "vitest";
import Loading from "@/app/loading";
import { MotionProvider } from "@/components/MotionProvider";
import { StatusBadge } from "@/components/StatusBadge";
import { glide, panelDurationMs, reducedMotionQuery, reveal } from "./motion";

const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");

describe("dashboard motion", () => {
  it("keeps canvas and Framer durations aligned with CSS and limits the complete stagger", () => {
    expect(css).toContain("--motion-fast: 120ms");
    expect(css).toContain(`--motion-base: ${reveal.duration * 1000}ms`);
    expect(css).toContain(`--motion-panel: ${panelDurationMs}ms`);
    expect(glide).toEqual({ type: "spring", duration: 0.22, bounce: 0 });
    const delays = [...css.matchAll(/\.sy-stagger[^{}]+\{ animation-delay: (\d+)ms;/g)];
    expect(delays.map(([, delay]) => Number(delay))).toEqual([24, 48, 72]);
    expect(reveal.duration * 1000 + 72).toBeLessThanOrEqual(260);
  });

  it("starts with animations disabled until the browser provides its preference", () => {
    function Reader() {
      const { reducedMotion, skipAnimations, transition } = useContext(MotionConfigContext);
      return [reducedMotion, String(skipAnimations), transition?.duration].join("/");
    }
    const html = renderToStaticMarkup(createElement(MotionProvider, null, createElement(Reader)));
    expect(html).toBe("user/true/0");
  });

  it("disables decorative CSS, transitions and smooth scrolling at the system preference", () => {
    const reduced = css.split(`@media ${reducedMotionQuery}`)[1];
    expect(reduced).toContain("animation: none !important");
    expect(reduced).toContain("transition: none !important");
    expect(reduced).toContain("scroll-behavior: auto !important");
    expect(css).not.toMatch(/animation: flow-highlight[^;]*infinite/);
  });

  it("keeps loading and deploy state readable in static markup", () => {
    const skeleton = renderToStaticMarkup(createElement(Loading));
    expect(skeleton).toContain('role="status" aria-label="Loading services"');
    const badge = renderToStaticMarkup(createElement(StatusBadge, { status: "running" }));
    expect(badge).toContain("Deploying...");
    expect(badge).not.toContain("animate-pulse");
  });
});
