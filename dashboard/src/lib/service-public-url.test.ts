import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PublicUrlBar, ServiceDomainLink, ServiceOpenLink } from "@/components/service/ServiceOpenLink";
import type { AppDomain, Application, ComposeService, Database } from "./dokploy";
import { serializeServiceDescription } from "./service-notes";
import { getServicePublicUrls, publicDomainUrl, serviceRoleLabel } from "./service-public-url";

function domain(host: string, https = true, path: string | null = null): AppDomain {
  return { host, https, path, domainId: host, port: 3000, certificateType: "none", serviceName: null };
}

const dashboard = {
  kind: "application", name: "Workshop Dashboard", status: "done", appName: "workshop-01",
  env: "URL=https://credential-sentinel.invalid", domains: [domain("workshop.junipercycles.local")],
} as Application;

describe("public service destinations", () => {
  it("keeps the first valid HTTPS route, even locally, plus other distinct links without container ports", () => {
    const app = {
      ...dashboard,
      domains: [
        domain("legacy.local", false), domain("bad user@example.test"),
        domain("WORKSHOP.junipercycles.local", true, "/admin/"), domain("shop.example.com"),
        domain("shop.example.com", true, "/"), domain("legacy.local", false, "/preview"),
      ],
    };
    const original = structuredClone(app.domains);
    expect(getServicePublicUrls(app)).toEqual([
      "https://workshop.junipercycles.local/admin/", "https://shop.example.com/",
      "http://legacy.local/", "http://legacy.local/preview",
    ]);
    expect(app.domains).toEqual(original);
  });

  it("opens the desktop HTTP listener and keeps the container port out of the link", () => {
    const local = { ...domain("app.localhost", false), port: 3000, localHttpPort: 9090 };
    const service = { ...dashboard, domains: [local] };
    expect(getServicePublicUrls(service)).toEqual(["http://app.localhost:9090/"]);
    expect(renderToStaticMarkup(createElement(ServiceOpenLink, { service }))).toContain('href="http://app.localhost:9090/"');
    for (const localHttpPort of [0, -1, 65536, 1.2, NaN]) {
      expect(publicDomainUrl({ ...local, localHttpPort })).toBeNull();
    }
    expect(publicDomainUrl({ ...local, host: "app.localhost.example" })).toBe("http://app.localhost.example/");
  });

  it("retains disabled domains for repair without offering any disabled link", () => {
    const disabled = [
      { ...domain("off.example"), enabled: false },
      { ...domain("off.localhost", false), enabled: false, localHttpPort: 9090, preferLocalHttp: true },
    ];
    for (const entry of disabled) {
      expect(publicDomainUrl(entry)).toBeNull();
      const html = renderToStaticMarkup(createElement(ServiceDomainLink, { domain: entry }));
      expect(html).toContain(entry.host);
      expect(html).not.toContain("href=");
    }
    expect(getServicePublicUrls({ ...dashboard, domains: disabled })).toEqual([]);
    expect(getServicePublicUrls({ ...dashboard, domains: [...disabled, domain("active.example")] }))
      .toEqual(["https://active.example/"]);
  });

  it("puts HTTPS first and loopback last for remote or unknown viewers", () => {
    const local = { ...domain("app.localhost", false), localHttpPort: 9090 };
    const service = { ...dashboard, domains: [
      local, domain("localhost"), domain("127.0.0.1"), domain("::1"),
      domain("web-abcdef-203-0-113-50.sslip.io"), domain("shop.203.0.113.50.sslip.io", false),
    ] };
    expect(getServicePublicUrls(service)).toEqual([
      "https://web-abcdef-203-0-113-50.sslip.io/", "http://shop.203.0.113.50.sslip.io/",
      "http://app.localhost:9090/", "https://localhost/", "https://127.0.0.1/", "https://[::1]/",
    ]);
    const html = renderToStaticMarkup(createElement(ServiceOpenLink, { service }));
    expect(html).toContain('href="https://web-abcdef-203-0-113-50.sslip.io/"');
  });

  it("supports auto URLs, valid IP hosts and non-root routes", () => {
    expect(publicDomainUrl(domain("workshop-abcd-192-168-0-2.sslip.io", false))).toBe("http://workshop-abcd-192-168-0-2.sslip.io/");
    expect(publicDomainUrl(domain("192.168.0.2", false, "/api/v1"))).toBe("http://192.168.0.2/api/v1");
    expect(publicDomainUrl(domain("::1", false))).toBe("http://[::1]/");
  });

  it.each([
    "", " ", "broken host", "user:pass@demo.test", "javascript:alert(1)", "//demo.test",
    "data:text/plain,hello", "https://demo.test", "demo.test:99999", "demo.test/other",
    "demo.test#x", "demo.test?token=123", "demo.test\n.evil.test", "demo..test", "*.example.test",
    "0x7f000001", "127.1", "999.999.1.1", "example.123",
  ])("rejects malformed or ambiguous hosts %j in Networking as well as Overview", (host) => {
    const record = domain(host);
    expect(publicDomainUrl(record)).toBeNull();
    expect(renderToStaticMarkup(createElement(ServiceDomainLink, { domain: record }))).not.toContain("href=");
  });

  it.each(["//evil.test", "/\\evil.test", "javascript:alert(1)", "/bad path", "/%zz", "/\x00", "/route?key=bad", "/#data"])(
    "does not treat malformed path %j as a URL", (path) => {
      expect(publicDomainUrl(domain("demo.test", true, path))).toBeNull();
    },
  );

  it("does not invent an HTTP URL from a database's external port or environment values", () => {
    const service = { kind: "database", externalHost: "db.example.test", externalPort: 5432, env: dashboard.env } as Database;
    expect(getServicePublicUrls(service)).toEqual([]);
    expect(renderToStaticMarkup(createElement(ServiceOpenLink, { service, compact: true }))).toBe("");
  });
});

describe("role-based open actions", () => {
  it.each([
    ["Workshop Dashboard", "Dashboard"], ["orders_API", "API"], ["PublicSite", "Site"],
    ["my-app", "App"], ["queue-worker", "Worker"], ["capillary", "Dashboard"],
  ])("labels %s as %s", (name, label) => {
    expect(serviceRoleLabel({ ...dashboard, name })).toBe(label);
  });

  it("honors an explicit role over name hints and never uses notes as link text", () => {
    const description = serializeServiceDescription({ notes: "private note", role: "dashboard" });
    expect(serviceRoleLabel({ ...dashboard, name: "payments API", description })).toBe("Dashboard");
  });

  it.each(["application", "compose"] as const)("uses one primary URL across the %s drawer and keeps the rest accessible", (kind) => {
    const service = {
      ...dashboard, kind, domains: [domain("legacy.local", false), domain("javascript:alert(1)"), ...dashboard.domains],
    } as Application | ComposeService;
    const card = renderToStaticMarkup(createElement(PublicUrlBar, { service, onAddDomain: vi.fn() }));
    const compact = renderToStaticMarkup(createElement(ServiceOpenLink, { service, compact: true }));
    expect(card).toContain("Open Dashboard");
    expect(card).toContain("live status unknown");
    expect(card).toContain('href="http://legacy.local/"');
    expect(compact).toContain('aria-label="Open Dashboard"');
    expect(compact).not.toContain("legacy.local");
    for (const html of [card, compact]) {
      expect(html).toContain('href="https://workshop.junipercycles.local/"');
      expect(html).not.toMatch(/javascript:|credential-sentinel/);
      for (const link of html.match(/<a\b[^>]+>/g) ?? []) {
        expect(link).toContain('target="_blank" rel="noopener noreferrer"');
      }
    }
  });

  it.each([[], [domain("javascript:alert(1)")]].map((domains) => ({ domains })))(
    "makes the whole empty URL card a Networking action when no URL is usable", ({ domains }) => {
      const service = { ...dashboard, domains };
      const onAddDomain = vi.fn();
      const card = PublicUrlBar({ service, onAddDomain });
      expect(card.type).toBe("button");
      const html = renderToStaticMarkup(card);
      expect(html).toContain("Add domain / Expose URL");
      expect(html).not.toMatch(/href=|javascript:|No domain yet/);
      expect(ServiceOpenLink({ service, compact: true })).toBeNull();
      card.props.onClick();
      expect(onAddDomain).toHaveBeenCalledOnce();
    },
  );
});
