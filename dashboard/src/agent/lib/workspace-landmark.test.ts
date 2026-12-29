import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const loadWorkspace = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  unstable_rethrow: () => {},
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("@/agent/lib/dokploy", () => ({ loadWorkspace, inferEdges: () => [], currentAccount: async () => ({ role: "owner" }) }));
vi.mock("@/agent/lib/collector", () => ({ ensureCollector: () => {} }));
vi.mock("@/agent/lib/volume-usage.server", () => ({ withVolumeSizes: async (projects: unknown) => projects }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => ({ value: "test-session" }) }),
}));
vi.mock("@/agent/lib/session", () => ({
  SESSION_COOKIE: "switchyard_session",
  openSession: () => ({ email: "test@example.test" }),
}));
vi.mock("@/agent/components/Workspace", () => ({
  Workspace: () => createElement("section", null, "Workspace contents"),
}));

import Page from "@/app/agent/apps/page";

afterEach(() => vi.restoreAllMocks());

describe("workspace landmark", () => {
  it("wraps the loaded workspace in one main landmark", async () => {
    loadWorkspace.mockResolvedValueOnce({ services: [], projects: [] });
    const html = renderToStaticMarkup(await Page());

    expect(html.match(/<main(?:\s|>)/g)).toHaveLength(1);
    expect(html).toMatch(/^<main>.*Workspace contents.*<\/main>$/);
  });

  it.each([
    [new Error("Test workspace failure"), "Something went wrong"],
    [Object.assign(new Error("Test connection failure"), { code: "ECONNREFUSED" }), "Your apps can&#x27;t be shown right now"],
  ])("keeps the error panel inside one main landmark (%s)", async (error, heading) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    loadWorkspace.mockRejectedValueOnce(error);
    const html = renderToStaticMarkup(await Page());

    expect(html.match(/<main(?:\s|>)/g)).toHaveLength(1);
    expect(html).toMatch(/^<main\s[^>]*>.*<\/main>$/);
    expect(html).toContain(`>${heading}</h1>`);
    expect(html).toContain("Try again");
  });
});
