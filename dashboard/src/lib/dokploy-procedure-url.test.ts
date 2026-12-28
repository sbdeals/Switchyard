import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => vi.stubEnv("DOKPLOY_URL", "https://control.test:9443/proxy/"));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("./session", () => ({
  SESSION_COOKIE: "fixture",
  openSession: () => ({ dokployCookie: "fixture" }),
}));
vi.mock("./docker", () => ({}));
vi.mock("@/agent/lib/session", () => ({
  SESSION_COOKIE: "fixture",
  openSession: () => ({ dokployCookie: "fixture" }),
}));

import { request as workspace } from "./dokploy";
import { request as agent, quietly } from "@/agent/lib/dokploy";
import { dokployProcedureUrl } from "./dokploy-procedure";

const send = vi.fn<typeof fetch>(async () => Response.json({}));
beforeEach(() => {
  vi.stubGlobal("fetch", send.mockClear());
});
afterEach(() => { vi.unstubAllGlobals(); });
afterAll(() => { vi.unstubAllEnvs(); });

it.each(["ftp://control.test", "https://user@control.test", "https://control.test/?v=2", "https://control.test/#part"])(
  "rejects unsupported endpoint configuration %s", (base) => {
    expect(() => dokployProcedureUrl(base, "project.all")).toThrow("Invalid Dokploy endpoint.");
  },
);

describe.each([["workspace", workspace], ["agent", agent], ["agent background", quietly]] as const)("%s", (_, request) => {
  it.each(["project.all", "trpc/settings.getIp"])("keeps %s on the configured API path", async (procedure) => {
    await request(procedure);
    expect(send).toHaveBeenCalledWith(`https://control.test:9443/proxy/api/${procedure}`,
      expect.objectContaining({ redirect: "error", cache: "no-store" }));
  });

  it("preserves query data without changing the configured host, route or fragment", async () => {
    const search = "https://example.test/a?b=hello world&c=1#part";
    await request(`backup.listBackupFiles?destinationId=abc&search=${encodeURIComponent(search)}`);
    const url = new URL(String(send.mock.calls[0][0]));
    expect(url.origin).toBe("https://control.test:9443");
    expect(url.pathname).toBe("/proxy/api/backup.listBackupFiles");
    expect(url.hash).toBe("");
    expect([...url.searchParams]).toEqual([["destinationId", "abc"], ["search", search]]);
  });

  it.each(["https://example.test", "//example.test", "../project.all", "trpc/../project.all",
    "user%2Fproject.all", "project.all#other", "project\\all", "project.all\n"])(
    "rejects a non-procedure before sending credentials (%j)", async (path) => {
      await expect(request(path)).rejects.toThrow("Invalid Dokploy procedure.");
      expect(send).not.toHaveBeenCalled();
    },
  );
});
