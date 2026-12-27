import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PublisherApp } from "@/lib/site-publisher/model";
import { DomainTools } from "./DomainTools";
import { PublishWizard } from "./PublishWizard";

const density = vi.hoisted(() => ({ mode: "simple" }));
vi.mock("@/components/platform/Density", () => ({ useDensity: () => density }));

const app: PublisherApp = {
  id: "shop", name: "Corner shop", canPublish: true, busy: false, releases: [], suggestedFramework: "astro",
  domains: [{
    id: "store", url: "https://store.example.test/",
    monitor: { threshold: 1, failures: 1, down: true, history: [{ status: 500, latencyMs: 10, at: 100, ok: false }] },
  }],
};
const send = vi.fn();

beforeEach(() => {
  density.mode = "simple";
  send.mockClear();
});

describe("publisher progressive disclosure", () => {
  it("keeps failures visible above closed panels and offers the same controls in Pro", () => {
    const render = () => renderToStaticMarkup(createElement(DomainTools, { app, send }));
    const simple = render();
    expect(simple).toContain("Check your web address");
    expect(simple.indexOf("This site was down")).toBeGreaterThan(-1);
    expect(simple.indexOf("This site was down")).toBeLessThan(simple.indexOf("<details"));
    expect(simple).not.toContain("<details open");
    density.mode = "pro";
    const pro = render();
    expect(pro).toContain("Domain and TLS checklist");
    expect(pro.match(/<details open/g)).toHaveLength(2);
    for (const html of [simple, pro]) {
      for (const id of ["domains", "domain-check", "preview", "uptime"]) expect(html).toContain(`id="${id}"`);
      expect(html).toContain("Check uptime");
      expect(html).toContain("Check domain");
      expect(html).toMatch(/disabled="">Create link/);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("preserves the selected framework and build warning when changing labels", () => {
    for (const mode of ["simple", "pro"]) {
      density.mode = mode;
      const html = renderToStaticMarkup(createElement(PublishWizard, { app, send }));
      expect(html).toContain(mode === "simple" ? "Publish your site" : "Publish a release");
      expect(html).toContain("Publishing saves these build settings and starts a deployment.");
      expect(html).toMatch(/checked="" value="astro"/);
      expect(html).toContain("Astro");
      expect(html).toContain("Business site or blog");
    }
    expect(send).not.toHaveBeenCalled();
  });
});
