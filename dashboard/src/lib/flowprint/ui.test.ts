import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import { redirect } from "next/navigation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LoginPage from "@/app/login/page";
import FlowprintPage from "@/app/flowprint/page";
import { Casebook } from "@/components/flowprint/Casebook";
import { JourneyMap } from "@/components/flowprint/JourneyMap";
import { SourceDialog } from "@/components/flowprint/SourceDialog";
import { proxy } from "@/proxy";
import { buildJourneys, summarize } from "./analysis";
import { bikeShop, printShop } from "./demo";
import { HOUR } from "./types";

const mocks = vi.hoisted(() => ({ cookies: vi.fn(), listLocalPostgres: vi.fn(), fetch: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: mocks.cookies }));
vi.mock("@/lib/dokploy", () => ({ listLocalPostgres: mocks.listLocalPostgres }));
vi.mock("@/lib/session", () => ({ SESSION_COOKIE: "switchyard_session", openSession: vi.fn() }));
vi.mock("@/app/login/actions", () => ({ loginAction: vi.fn(), signupAction: vi.fn() }));

const database = { id: "shop-id", name: "Private database" };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.listLocalPostgres.mockResolvedValue([database]);
  vi.stubGlobal("fetch", mocks.fetch);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Flowprint entry points", () => {
  it("keeps the dashboard and API protected even when the URL asks for a demo", () => {
    const request = (path: string) => proxy(new NextRequest("http://dashboard.test" + path));
    expect(request("/login?demo=flowprint").headers.get("x-middleware-next")).toBe("1");
    const location = request("/flowprint?demo=flowprint").headers.get("location");
    expect(new URL(location!).pathname).toBe("/login");
    expect(request("/api/flowprint?demo=flowprint").status).toBe(401);
  });

  it("renders a working example without touching the session, workspace or network", async () => {
    const errors = vi.spyOn(console, "error");
    const searchParams = Promise.resolve({ demo: "flowprint", database: database.id });
    const page = await LoginPage({ searchParams });
    expect(page.props).toMatchObject({ publicDemo: true, databases: [] });
    const html = renderToStaticMarkup(page);
    expect(html).toContain(bikeShop.name);
    expect(html).toContain('aria-label="Target in hours"');
    expect(html).toContain('type="range"');
    expect(html).toContain('aria-label="Handoff to shorten"');
    expect(html).toContain("+216");
    expect(html).not.toContain(database.name);
    expect(errors).not.toHaveBeenCalled();
    expect(mocks.cookies).not.toHaveBeenCalled();
    expect(mocks.listLocalPostgres).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("gives an empty signed-in workspace the interactive example and a return to Services", async () => {
    mocks.listLocalPostgres.mockResolvedValueOnce([]);
    const html = renderToStaticMarkup(await FlowprintPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain(bikeShop.name);
    expect(html).toContain('href="/"');
    expect(html).not.toContain("<dialog");
  });

  it("hides Postgres controls in the public picker even with accidental database props", () => {
    const html = renderToStaticMarkup(createElement(SourceDialog, {
      publicDemo: true, databases: [database], initialDatabase: database.id,
      onClose: vi.fn(), onLoad: vi.fn(),
    }));
    expect(html).toContain("CSV file");
    expect(html).toContain(bikeShop.name);
    expect(html).toContain(printShop.name);
    expect(html).not.toContain("Postgres");
    expect(html).not.toContain(database.name);
  });

  it("opens a database only for a current, exact picker match", async () => {
    const page = async (database: string | string[]) =>
      renderToStaticMarkup(await FlowprintPage({ searchParams: Promise.resolve({ database }) }));
    const html = await page(database.id);
    expect(html).toContain("<dialog");
    expect(html).toContain("Postgres");
    expect(html).toContain(database.name);
    for (const stale of ["missing", [database.id, "other"]]) {
      expect(await page(stale)).not.toContain("<dialog");
    }
    expect(mocks.listLocalPostgres).toHaveBeenCalledTimes(3);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("never includes an upstream failure in fallback UI or serialized props", async () => {
    mocks.listLocalPostgres.mockRejectedValueOnce(new Error("Dokploy rejected private-sentinel"));
    const page = await FlowprintPage({ searchParams: Promise.resolve({ database: database.id }) });
    expect(page.props).toMatchObject({ databases: [], discoveryFailed: true });
    expect(JSON.stringify(page.props)).not.toContain("private-sentinel");
    const html = renderToStaticMarkup(page);
    expect(html).not.toContain("private-sentinel");
    expect(html).not.toContain(database.name);
  });

  it("preserves the login redirect on session expiry", async () => {
    mocks.listLocalPostgres.mockImplementationOnce(() => redirect("/login"));
    await expect(FlowprintPage({ searchParams: Promise.resolve({}) })).rejects.toThrow("NEXT_REDIRECT");
  });
});

describe("Flowprint accessible detail", () => {
  const journeys = buildJourneys([
    { id: "#1", stage: "Start", at: 0 },
    { id: "#1", stage: "Box & seal", at: HOUR },
    { id: "#2", stage: "Start", at: 0 },
    { id: "#2", stage: "Box & seal", at: 3 * HOUR },
    { id: "#2", stage: "Collect", at: 4 * HOUR },
  ]);
  const stats = summarize(journeys, 3 * HOUR);

  it("names interactive ribbons and announces the active handoff", () => {
    const html = renderToStaticMarkup(createElement(JourneyMap, {
      stats, selected: stats.handoffs[0], onSelect: vi.fn(),
    }));
    const ribbons = html.match(/<g\b[^>]*role="button"[^>]*>/g) ?? [];
    expect(ribbons).toHaveLength(2);
    expect(ribbons[0]).toContain("Start → Box &amp; seal");
    expect(ribbons[0]).toContain('aria-pressed="true"');
    expect(ribbons[1]).toContain('aria-pressed="false"');
    expect(ribbons[1]).toContain('tabindex="0"');
  });

  it("starts with the slowest case and distinguishes the projected result from recorded timestamps", () => {
    const html = renderToStaticMarkup(createElement(Casebook, {
      journeys, targetMs: 3 * HOUR, selected: stats.handoffs[0], cutPercent: 50, onClose: vi.fn(),
    }));
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('aria-label="Timeline for case #2"');
    expect(html).toContain("2h 30m");
    expect(html).toContain("Would meet");
    expect(html).toContain("1970-01-01T04:00:00.000Z");
  });
});
