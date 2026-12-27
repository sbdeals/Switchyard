import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchPublisher, Publisher } from "@/components/site-publisher/Publisher";
import { inspectFiles, PublishWizard, Releases } from "@/components/site-publisher/PublishWizard";
import { DomainTools } from "@/components/site-publisher/DomainTools";
import type { PublisherApp } from "./model";

type Button = { onClick: () => void; disabled?: boolean; "aria-label"?: string; className: string };
const buttons = vi.hoisted(() => [] as Button[]);

// Capture native button callbacks while rendering under the dashboard's Node test environment.
vi.mock("react/jsx-runtime", async original => {
  const runtime = await original<typeof import("react/jsx-runtime")>();
  const capture = (render: typeof runtime.jsx): typeof runtime.jsx => (type, props, key) => {
    if (type === "button") buttons.push(props as Button);
    return render(type, props, key);
  };
  return { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) };
});
vi.mock("react/jsx-dev-runtime", async original => {
  const runtime = await original<typeof import("react/jsx-dev-runtime")>();
  const jsxDEV: typeof runtime.jsxDEV = (type, props, ...rest) => {
    if (type === "button") buttons.push(props as Button);
    return runtime.jsxDEV(type, props, ...rest);
  };
  return { ...runtime, jsxDEV };
});

const app: PublisherApp = {
  id: "site", name: "<script>untrusted</script>", canPublish: true, busy: false, suggestedFramework: "static",
  domains: [{
    id: "main", url: "https://example.org/",
    monitor: { threshold: 2, failures: 2, down: true, history: [{ at: 100, latencyMs: 33, ok: false, status: 502 }] },
    checklist: {
      dns: { a: true, aaaa: true, cname: false, matchesServer: true }, checkedAt: 100,
      certificate: "issued", hstsReady: true, hstsEnabled: false, redirect: "apex",
      redirectFrom: "www.example.org", redirectTo: "example.org", redirectReady: true,
    },
  }],
  releases: [
    { id: "one", createdAt: "2026-05-28T12:00:00Z", commit: null, current: true, restorable: false, diff: "Latest build" },
    { id: "two", createdAt: "2026-05-27T12:00:00Z", commit: null, current: false, restorable: true, diff: "One day ago" },
  ],
};

afterEach(() => {
  buttons.length = 0;
  vi.unstubAllGlobals();
});

describe("website publisher", () => {
  it("announces loading and shows an accessible refresh button", () => {
    const html = renderToStaticMarkup(createElement(Publisher));
    expect(html).toContain('role="status"');
    expect(html).toContain("Contacting the publisher");
    expect(html).toContain("Refresh");
  });

  it("lets the publisher choose four presets, escapes names, and sends only the selected settings", () => {
    const send = vi.fn();
    const html = renderToStaticMarkup(createElement(PublishWizard, { app, send }));
    expect(html.match(/type="radio"/g)).toHaveLength(4);
    expect(html).toContain("Output folder");
    expect(html).toContain("Files stay in your browser");
    expect(html).not.toContain("<script>");
    buttons.find(button => button.className === "sy-primary")!.onClick();
    expect(send).toHaveBeenCalledExactlyOnceWith({ action: "publish", appId: "site", framework: "static", output: "public" });
  });

  it.each([{ canPublish: false }, { busy: true }, { suggestedFramework: null }])("disables unsafe publishes with %j", options => {
    renderToStaticMarkup(createElement(PublishWizard, { app: { ...app, ...options }, send: vi.fn() }));
    expect(buttons.find(button => button.className === "sy-primary")?.disabled).toBe(true);
  });

  it("requires confirmation before rolling back an eligible snapshot", () => {
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal("window", { confirm });
    const send = vi.fn();
    const html = renderToStaticMarkup(createElement(Releases, { app, send }));
    expect(html).toContain(">Latest completed build</span>");
    expect(html).not.toMatch(/success|succeed|color-ok|>Current</i);
    expect(html).toContain("One day ago");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]["aria-label"]).toContain("Roll back to release");
    buttons[0].onClick();
    expect(send).not.toHaveBeenCalled();
    buttons[0].onClick();
    expect(send).toHaveBeenCalledExactlyOnceWith({ action: "rollback", appId: "site", releaseId: "two" });
  });

  it("reads bounded local metadata without uploading files or running scripts", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const manifest = new File(['{"devDependencies":{"vite":"1"},"scripts":{"build":"invalid"}}'], "package.json");
    await expect(inspectFiles([manifest])).resolves.toBe("vite");
    await expect(inspectFiles([new File(["{"], "package.json"), new File([], "astro.config.mjs")])).resolves.toBe("astro");
    await expect(inspectFiles([new File([" ".repeat(524289), '{"dependencies":{"next":"1"}}'], "package.json")])).resolves.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("explains DNS, certificate, redirects and outage state in text and scopes actions by IDs", () => {
    const send = vi.fn();
    const html = renderToStaticMarkup(createElement(DomainTools, { app, send }));
    for (const label of ["A, AAAA", "Issued and trusted", "www.example.org to example.org (verified)", "Down", "502", "33 ms"]) {
      expect(html).toContain(label);
    }
    for (const button of buttons) button.onClick();
    expect(send.mock.calls.map(row => row[0])).toEqual([
      { appId: "site", domainId: "main", action: "check", redirect: "apex" },
      { appId: "site", domainId: "main", action: "preview", minutes: 30 },
      { appId: "site", domainId: "main", action: "probe", threshold: 2 },
    ]);
  });

  it("offers only the selected domain's local signed preview and suppresses referrers", () => {
    const render = (url: string) => renderToStaticMarkup(createElement(DomainTools, { app, send: vi.fn(), preview: { url, expiresAt: 2_000_000_000_000 } }));
    const html = render("/api/site-publisher/preview?token=site.main.123.signature");
    expect(html).toContain('rel="noreferrer"');
    expect(html).toContain("Copy link");
    expect(html).toContain("Expires");
    for (const stale of ["javascript:alert(1)", "//evil.test", "/api/site-publisher/preview?token=site.other.123.signature"]) {
      expect(render(stale)).not.toContain("Open preview");
    }
  });

  it("offers workspace configuration for a missing domain and disables previews until a release succeeds", () => {
    const render = (a: PublisherApp) => renderToStaticMarkup(createElement(DomainTools, { app: a, send: vi.fn() }));
    const html = render({ ...app, domains: [] });
    expect(html).toContain("tab=domains");
    expect(html).not.toContain("Create link");
    expect(render({ ...app, releases: [] })).toMatch(/disabled="">Create link/);
  });

  it("refreshes without caching and sends JSON commands only to the publisher endpoint", async () => {
    const fetch = vi.fn(async () => Response.json({ apps: [app] }));
    vi.stubGlobal("fetch", fetch);
    await expect(fetchPublisher()).resolves.toEqual({ apps: [app] });
    expect(fetch).toHaveBeenCalledWith("/api/site-publisher", expect.objectContaining({ cache: "no-store", redirect: "error" }));
    const command = { action: "probe" as const, appId: app.id, domainId: "main", threshold: 3 };
    await fetchPublisher(command);
    expect(fetch).toHaveBeenCalledWith("/api/site-publisher", expect.objectContaining({
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(command), redirect: "error",
    }));
  });
});
