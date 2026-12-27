import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "sealed" }) }) }));
vi.mock("next/navigation", () => ({ redirect: () => { throw new Error("Login required"); }, unstable_rethrow: () => {} }));
vi.mock("./session", () => ({
  SESSION_COOKIE: "test-session",
  openSession: () => ({ dokployCookie: "current-user-session" }),
}));
vi.mock("./docker", () => ({}));

import { ensureAutoDomain, generateHostFor, isAutoDomainHost } from "./dokploy";
import { parseAutoDomainHost } from "./auto-domains";

let pendingDir: string;
const fetchMock = vi.fn<typeof fetch>();
const respond = (value: unknown) => new Response(JSON.stringify(value));
// ensureAutoDomain checks ownership first (project.all), then reads the app.
const owned = [{ projectId: "p", environments: [{ environmentId: "e", applications: [{ applicationId: "web" }] }] }];
const app = (domains: { host: string }[]) => ({ appName: "web-runtime", sourceType: "docker", dockerImage: "nginx", env: "", domains });

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("SWITCHYARD_HOST_IP", "203.0.113.50");
  pendingDir = mkdtempSync(path.join(tmpdir(), "auto-domain-"));
  vi.stubEnv("SWITCHYARD_PENDING_CHANGES_DIR", pendingDir);
});
afterEach(() => {
  rmSync(pendingDir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("automatic URL generation after host IP changes", () => {
  it.each([
    ["web-abcdef-192-0-2-10.sslip.io", "web-abcdef-203-0-113-50.sslip.io", "letsencrypt"],
    ["web-abcdef.192.0.2.10.traefik.me", "web-abcdef.203.0.113.50.traefik.me", "none"],
  ])("uses the current host IP in newly generated %s", async (candidate, expectedHost, certificateType) => {
    fetchMock.mockResolvedValueOnce(respond(candidate));
    await expect(generateHostFor("web")).resolves.toEqual({
      host: expectedHost, https: true, certificateType,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({ Cookie: "current-user-session" });
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/domain\.generateDomain$/);
  });

  it.each([
    ["web-abcdef-198-51-100-7.sslip.io", "web-abcdef-198-51-100-7.sslip.io"], // Behind a router, Dokploy knows the public address.
    ["web-abcdef-192-168-1-9.sslip.io", "web-abcdef-192-168-1-20.sslip.io"],
  ])("with a private host IP, turns %s into %s", async (candidate, expectedHost) => {
    vi.stubEnv("SWITCHYARD_HOST_IP", "192.168.1.20");
    fetchMock.mockResolvedValueOnce(respond(candidate));
    await expect(generateHostFor("web")).resolves.toMatchObject({ host: expectedHost });
    fetchMock
      .mockResolvedValueOnce(respond(owned))
      .mockResolvedValueOnce(respond(app([])))
      .mockResolvedValueOnce(respond(candidate))
      .mockResolvedValueOnce(respond(app([])))
      .mockResolvedValueOnce(respond({}))
      .mockResolvedValueOnce(respond(app([])));
    await expect(ensureAutoDomain("web", 8080)).resolves.toMatchObject({ host: expectedHost });
  });

  it.each([null, "web-abcdef-127-0-0-1.sslip.io", "custom.example.test"])(
    "mints a recognizable fallback when Dokploy returns %s", async (candidate) => {
      fetchMock.mockResolvedValueOnce(respond(candidate));
      const generated = await generateHostFor("A long application name ".repeat(10));
      expect(generated).toMatchObject({ https: true, certificateType: "letsencrypt" });
      expect(parseAutoDomainHost(generated.host)?.ip).toBe("203.0.113.50");
      expect(generated.host.split(".")[0].length).toBeLessThanOrEqual(63);
    },
  );

  it.each(["web-abcdef-192-0-2-10.sslip.io", "web-runtime.192.0.2.10.sslip.io"])(
    "leaves an existing stale automatic URL unchanged until explicit repair: %s", async (host) => {
      fetchMock.mockResolvedValueOnce(respond(owned)).mockResolvedValueOnce(respond(app([{ host }])));
      await expect(ensureAutoDomain("web", 8080)).resolves.toMatchObject({ host: host });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it("keeps custom wildcard hosts distinct and creates an automatic host without modifying them", async () => {
    const custom = "shop.192.0.2.10.sslip.io";
    expect(isAutoDomainHost(custom, "web-runtime")).toBe(false);
    fetchMock
      .mockResolvedValueOnce(respond(owned))
      .mockResolvedValueOnce(respond(app([{ host: custom }])))
      .mockResolvedValueOnce(respond("web-abcdef-192-0-2-10.sslip.io"))
      .mockResolvedValueOnce(respond(app([{ host: custom }]))) // pending-change baseline
      .mockResolvedValueOnce(respond({}))
      .mockResolvedValueOnce(respond(app([{ host: custom }])));
    await expect(ensureAutoDomain("web", 8080)).resolves.toMatchObject({ host: "web-abcdef-203-0-113-50.sslip.io" });
    expect(fetchMock.mock.calls.map(([url]) => String(url).split("/api/")[1])).toEqual([
      "project.all", "application.one?applicationId=web", "domain.generateDomain",
      "application.one?applicationId=web", "domain.create", "application.one?applicationId=web",
    ]);
    expect(JSON.parse(String(fetchMock.mock.calls[4][1]?.body))).toEqual({
      applicationId: "web", host: "web-abcdef-203-0-113-50.sslip.io", port: 8080,
      https: true, certificateType: "letsencrypt",
    });
  });

  it("requires a configured local router on a managed desktop and keeps its port out of the host", async () => {
    vi.stubEnv("SWITCHYARD_HOST_IP", "");
    vi.stubEnv("SWITCHYARD_LOCAL_HTTP_PORT", "0");
    await expect(generateHostFor("web")).rejects.toThrow("local-ingress up");
    vi.stubEnv("SWITCHYARD_LOCAL_HTTP_PORT", "8080");
    expect(await generateHostFor("web".repeat(80))).toMatchObject({
      host: expect.stringMatching(/^[a-z0-9-]{1,63}\.localhost$/), https: false, certificateType: "none",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retains local desktop generation without consulting Dokploy", async () => {
    vi.stubEnv("SWITCHYARD_HOST_IP", "");
    await expect(ensureAutoDomain("web", 80)).resolves.toBeNull();
    expect(await generateHostFor("web")).toMatchObject({
      host: expect.stringMatching(/^web-[a-z0-9]+\.localhost$/), https: false, certificateType: "none",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an invalid configured address before requesting a generated URL", async () => {
    vi.stubEnv("SWITCHYARD_HOST_IP", "203.0.113.999");
    await expect(generateHostFor("web")).rejects.toThrow("valid IPv4");
    await expect(ensureAutoDomain("web", 80)).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
