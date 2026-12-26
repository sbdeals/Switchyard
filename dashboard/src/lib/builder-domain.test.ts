import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readImageExposedPorts: vi.fn(async () => ["8080/tcp"]),
  redirectError: new Error("NEXT_REDIRECT"),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => ({ value: "test-session" }) }),
}));
vi.mock("next/navigation", () => ({
  redirect: () => { throw mocks.redirectError; },
  unstable_rethrow: (error: unknown) => {
    if (error === mocks.redirectError) throw error;
  },
}));
vi.mock("./session", () => ({
  SESSION_COOKIE: "test-session",
  openSession: () => ({ dokployCookie: "test-cookie" }),
}));
vi.mock("./docker", () => ({
  listRuntimeStates: async () => { throw new Error("No Docker in unit tests"); },
  readImageExposedPorts: mocks.readImageExposedPorts,
}));

import { managedAppPort, withManagedAppPort } from "./app-port-env";
import { ensureAutoDomain } from "./dokploy";

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const generatedHost = "demo-abcdef.192.0.2.10.traefik.me";
let pendingDir: string;

function respondApp(app: Record<string, unknown>) {
  const detail: Record<string, unknown> = {
    sourceType: "git", buildType: "dockerfile", env: null, buildArgs: null, buildSecrets: null, createEnvFile: false, ...app,
  };
  fetchMock.mockImplementation(async (url, init) => {
    const { pathname } = new URL(url);
    if (pathname === "/api/project.all") return Response.json([{ projectId: "p", environments: [{ environmentId: "e", applications: [{ applicationId: "app-1" }] }] }]);
    if (pathname === "/api/application.one") return Response.json(detail);
    if (pathname === "/api/domain.generateDomain") return Response.json(generatedHost);
    if (pathname === "/api/application.saveEnvironment") {
      detail.env = JSON.parse(String(init!.body)).env;
      return Response.json({});
    }
    if (pathname === "/api/domain.create") return Response.json({});
    throw new Error("Unexpected Dokploy request");
  });
  return detail;
}

function requests() {
  return fetchMock.mock.calls.map(([url, init]) => ({
    path: new URL(url).pathname + new URL(url).search,
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
  }));
}

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_HOST_IP", "192.0.2.10");
  pendingDir = mkdtempSync(path.join(tmpdir(), "builder-domain-"));
  vi.stubEnv("SWITCHYARD_PENDING_CHANGES_DIR", pendingDir);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => { throw new Error("Unexpected Dokploy request"); });
  vi.stubGlobal("fetch", fetchMock);
  mocks.readImageExposedPorts.mockClear();
});

afterEach(() => {
  rmSync(pendingDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Dockerfile port for generated domains", () => {
  it("routes to the detected EXPOSE port when no user port is configured", async () => {
    // Saving the detected builder has already written Switchyard's default PORT.
    const app = respondApp({ appName: "demo", domains: [], env: withManagedAppPort("", 3000) });

    await expect(ensureAutoDomain("app-1", undefined, 9090)).resolves.toMatchObject({ host: generatedHost });
    expect(requests().filter(({ body }) => body).map(({ path }) => path)).toEqual([
      "/api/application.saveEnvironment", "/api/domain.generateDomain", "/api/domain.create",
    ]);
    expect(requests().find(({ path }) => path === "/api/domain.create")?.body)
      .toEqual({ applicationId: "app-1", host: generatedHost, port: 9090, https: true, certificateType: "none" });
    expect(managedAppPort(String(app.env))).toBe(9090);
    expect(mocks.readImageExposedPorts).not.toHaveBeenCalled();
  });

  it.each([
    { name: "environment PORT", env: "NODE_ENV=production\nPORT=7070", domains: [], explicit: undefined, port: 7070 },
    { name: "explicit port", env: "PORT=7070", domains: [{ host: "custom.example", port: 6060 }], explicit: 5050, port: 5050 },
    { name: "existing domain port", env: "PORT=7070", domains: [{ host: "custom.example", port: 6060 }], explicit: undefined, port: 6060 },
  ])("preserves the $name over Dockerfile EXPOSE", async ({ env, domains, explicit, port }) => {
    respondApp({ appName: "demo", domains, env });

    await expect(ensureAutoDomain("app-1", explicit, 9090)).resolves.toMatchObject({ host: generatedHost });
    expect(requests().find(({ path }) => path === "/api/domain.create")?.body).toMatchObject({ port });
  });

  it("reuses an existing automatic domain without replacing its port", async () => {
    const app = respondApp({ appName: "demo", domains: [{ domainId: "domain-1", host: generatedHost, port: 4040 }] });

    await expect(ensureAutoDomain("app-1", 5050, 9090)).resolves.toMatchObject({ host: generatedHost });
    expect(requests().some(({ path }) => path.startsWith("/api/domain."))).toBe(false);
    expect(managedAppPort(String(app.env))).toBe(4040);
    expect(mocks.readImageExposedPorts).not.toHaveBeenCalled();
  });

  it("keeps the existing default port when no Dockerfile port is known", async () => {
    respondApp({ appName: "demo", domains: [] });

    await ensureAutoDomain("app-1");
    expect(requests().find(({ path }) => path === "/api/domain.create")?.body).toMatchObject({ port: 3000 });
  });

  it("keeps image EXPOSE discovery for Docker image apps", async () => {
    respondApp({ appName: "demo", domains: [], sourceType: "docker", dockerImage: "demo:latest" });

    await ensureAutoDomain("app-1");
    expect(mocks.readImageExposedPorts).toHaveBeenCalledWith("demo:latest", true);
    expect(requests().find(({ path }) => path === "/api/domain.create")?.body).toMatchObject({ port: 8080 });
  });

  it("does not contact Dokploy when automatic domain creation is disabled", async () => {
    vi.stubEnv("SWITCHYARD_HOST_IP", "");

    await expect(ensureAutoDomain("app-1", undefined, 9090)).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
