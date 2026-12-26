import { createHash } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import FleetPage from "../app/fleet/page";
import MigrationsPage from "../app/migrations/page";
import { SESSION_COOKIE, sealSession } from "./session";

const state = vi.hoisted(() => ({ token: "", upstream: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ cookie: `${SESSION_COOKIE}=${state.token}` }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => { throw new Error(url); },
}));
vi.mock("@/lib/client-actions", () => ({ SessionExpiredBanner: () => null }));
vi.mock("@/components/LogoutButton", () => ({ LogoutButton: () => null }));
vi.mock("@/components/fleet-mesh/FleetStudio", () => ({
  FleetStudio: (props: unknown) => createElement("pre", null, JSON.stringify(props)),
}));
vi.mock("@/components/migrations/MigrationStudio", () => ({
  MigrationStudio: (props: unknown) => createElement("pre", null, JSON.stringify(props)),
}));

const account = "Alice@Example.test";
const credential = "dokploy=session-canary";
beforeEach(() => {
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "planner-page-test-key");
  vi.stubGlobal("fetch", state.upstream);
  state.upstream.mockReset().mockImplementation(async () => Response.json([]));
  state.token = sealSession({ email: account, dokployCookie: credential });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe.each([
  { path: "/fleet", page: FleetPage, title: "Fleet mesh" },
  { path: "/migrations", page: MigrationsPage, title: "Guided migrations" },
])("$path", ({ path, page, title }) => {
  it("revalidates before rendering a single authenticated page without exposing credentials", async () => {
    const html = renderToStaticMarkup(await page());
    expect(state.upstream).toHaveBeenCalledTimes(1);
    const [url, init] = state.upstream.mock.calls[0];
    expect(url).toMatch(/\/api\/project\.all$/);
    expect(new Headers(init.headers).get("cookie")).toBe(credential);
    expect(html.match(/<main\b/g)).toHaveLength(1);
    expect(html).toContain(`>${title}</h1>`);
    expect(html).toContain("aria-current=\"page\"");
    expect(html).toContain("<pre>");
    expect(html).not.toContain(credential);
    expect(html).not.toContain(state.token);
    expect(html).not.toContain(account);
    if (path === "/fleet") expect(html).toContain(createHash("sha256").update(account.toLowerCase()).digest("hex"));
  });

  it("clears revoked and forged sessions and preserves the return path", async () => {
    const destination = `/api/session/expired?next=${encodeURIComponent(path)}`;
    state.upstream.mockResolvedValueOnce(new Response("expired", { status: 401 }));
    await expect(page()).rejects.toThrow(destination);
    state.token = "forged";
    await expect(page()).rejects.toThrow(destination);
    expect(state.upstream).toHaveBeenCalledTimes(1);
  });

  it("never mounts a studio or reflects backend errors after access denial or malformed data", async () => {
    for (const response of [new Response(credential, { status: 403 }), Response.json({ error: credential })]) {
      state.upstream.mockResolvedValueOnce(response);
      const html = renderToStaticMarkup(await page());
      expect(html).toContain('role="alert"');
      expect(html).not.toContain(credential);
      expect(html).not.toContain("<pre>");
    }
  });
});
