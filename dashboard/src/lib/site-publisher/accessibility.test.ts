import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DomainTools } from "@/components/site-publisher/DomainTools";
import { feedback } from "@/components/site-publisher/Publisher";
import { Releases } from "@/components/site-publisher/PublishWizard";
import type { PublisherApp } from "./model";

const release = {
  createdAt: "2026-12-24T12:00:00Z", current: false, restorable: true, commit: null, diff: "Previous version",
};
const app: PublisherApp = {
  id: "shop", name: "Shop", busy: false, canPublish: true, suggestedFramework: "static",
  domains: [{
    id: "store", url: "https://shop.example.com/",
    monitor: { threshold: 1, failures: 1, down: true, history: [{ status: 502, latencyMs: 37, at: 100, ok: false }] },
    checklist: {
      checkedAt: 100, dns: { a: true, aaaa: false, cname: false, matchesServer: false },
      hstsReady: false, hstsEnabled: false, redirect: "none", redirectReady: true, redirectFrom: null, redirectTo: null,
      certificate: "failed",
    },
  }],
  releases: [
    { ...release, id: "live", current: true, restorable: false },
    { ...release, id: "first" }, { ...release, id: "second" },
  ],
};

describe("publisher accessibility and stale controls", () => {
  it("distinguishes two rollback targets sharing the same display time", () => {
    const html = renderToStaticMarkup(createElement(Releases, { app, send: vi.fn() }));
    expect(html).toContain('aria-label="Roll back to release first from ');
    expect(html).toContain('aria-label="Roll back to release second from ');
  });

  it("never offers expired previews on switching back to a domain", () => {
    const url = "/api/site-publisher/preview?token=shop.store.123.signature";
    const html = renderToStaticMarkup(createElement(DomainTools, { app, send: vi.fn(), preview: { url, expiresAt: 123 } }));
    expect(html).toContain('role="status">Preview expired.');
    expect(html).not.toContain(url);
    expect(html).not.toContain("Copy link");
  });

  it("announces the actual selected domain outcome and handles removed domains", () => {
    const probe = { action: "probe", appId: "shop", domainId: "store", threshold: 1 } as const;
    expect(feedback(probe, { apps: [app] })).toBe("Down. HTTP 502 in 37 ms.");
    expect(feedback({ ...probe, domainId: "other" }, { apps: [app] })).toContain("No uptime result");
    expect(feedback({ action: "check", appId: "shop", domainId: "store", redirect: "none" },
      { apps: [app] })).toContain("needs attention");
  });
});
