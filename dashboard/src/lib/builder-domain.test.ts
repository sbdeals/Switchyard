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

import { ensureAutoDomain } from "./dokploy";

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const generatedHost = "demo.192.0.2.10.traefik.me";

function respond(...bodies: unknown[]) {
  for (const body of bodies) fetchMock.mockResolvedValueOnce(Response.json(body));
}

function requests() {
  return fetchMock.mock.calls.map(([url, init]) => ({
    path: new URL(url).pathname + new URL(url).search,
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
  }));
}

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_HOST_IP", "192.0.2.10");
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => { throw new Error("Unexpected Dokploy request"); });
  vi.stubGlobal("fetch", fetchMock);
  mocks.readImageExposedPorts.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Dockerfile port for generated domains", () => {
  it("routes to the detected EXPOSE port when no user port is configured", async () => {
    respond({ appName: "demo", domains: [], env: null }, generatedHost, {});

    await expect(ensureAutoDomain("app-1", undefined, 9090)).resolves.toBe(generatedHost);
    expect(requests()).toEqual([
      { path: "/api/application.one?applicationId=app-1", body: undefined },
      { path: "/api/domain.generateDomain", body: { appName: "demo" } },
      {
        path: "/api/domain.create",
        body: { applicationId: "app-1", host: generatedHost, port: 9090, https: true, certificateType: "none" },
      },
    ]);
    expect(mocks.readImageExposedPorts).not.toHaveBeenCalled();
  });

  it.each([
    { name: "environment PORT", env: "NODE_ENV=production\nPORT=7070", domains: [], explicit: undefined, port: 7070 },
    { name: "explicit port", env: "PORT=7070", domains: [{ host: "custom.example", port: 6060 }], explicit: 5050, port: 5050 },
    { name: "existing domain port", env: "PORT=7070", domains: [{ host: "custom.example", port: 6060 }], explicit: undefined, port: 6060 },
  ])("preserves the $name over Dockerfile EXPOSE", async ({ env, domains, explicit, port }) => {
    respond({ appName: "demo", domains, env }, generatedHost, {});

    await expect(ensureAutoDomain("app-1", explicit, 9090)).resolves.toBe(generatedHost);
    expect(requests().find(({ path }) => path === "/api/domain.create")?.body).toMatchObject({ port });
  });

  it("reuses an existing automatic domain without replacing its port", async () => {
    respond({ appName: "demo", domains: [{ domainId: "domain-1", host: generatedHost, port: 4040 }] });

    await expect(ensureAutoDomain("app-1", 5050, 9090)).resolves.toBe(generatedHost);
    expect(requests()).toEqual([{ path: "/api/application.one?applicationId=app-1", body: undefined }]);
    expect(mocks.readImageExposedPorts).not.toHaveBeenCalled();
  });

  it("keeps the existing default port when no Dockerfile port is known", async () => {
    respond({ appName: "demo", domains: [] }, generatedHost, {});

    await ensureAutoDomain("app-1");
    expect(requests().find(({ path }) => path === "/api/domain.create")?.body).toMatchObject({ port: 3000 });
  });

  it("keeps image EXPOSE discovery for Docker image apps", async () => {
    respond({ appName: "demo", domains: [], dockerImage: "demo:latest" }, generatedHost, {});

    await ensureAutoDomain("app-1");
    expect(mocks.readImageExposedPorts).toHaveBeenCalledWith("demo:latest");
    expect(requests().find(({ path }) => path === "/api/domain.create")?.body).toMatchObject({ port: 8080 });
  });

  it("does not contact Dokploy when automatic domain creation is disabled", async () => {
    vi.stubEnv("SWITCHYARD_HOST_IP", "");

    await expect(ensureAutoDomain("app-1", undefined, 9090)).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
