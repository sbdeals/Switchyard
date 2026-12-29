import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(), cookies: vi.fn(), sampleStatsOnce: vi.fn(), readRecentLogs: vi.fn(), writeLogs: vi.fn(), writeMetric: vi.fn(), writeReplayObservation: vi.fn(),
}));
vi.mock("server-only", () => ({}));
// Collector auth/timer tests do not depend on local builder provenance files.
vi.mock("./builder-selection-store", () => ({ readBuilderSelection: async () => undefined }));
vi.mock("@/lib/builder-selection-store", () => ({ readBuilderSelection: async () => undefined }));
vi.mock("@/lib/pending-changes-server", () => ({ readPendingChanges: async () => undefined }));
vi.mock("next/headers", () => ({ cookies: mocks.cookies }));
vi.mock("./docker", () => ({
  listRuntimeStates: vi.fn(async () => ({ compose: new Map(), swarm: new Map() })),
  deriveSwarmRuntime: vi.fn(), deriveComposeRuntime: vi.fn(),
}));
vi.mock("@/lib/docker", () => ({
  listRuntimeStates: vi.fn(async () => ({ compose: new Map(), swarm: new Map(), swarmReplicas: new Map() })),
  deriveSwarmRuntime: vi.fn(), deriveComposeRuntime: vi.fn(), containerHealth: vi.fn(),
  sampleStatsOnce: mocks.sampleStatsOnce, readRecentLogs: mocks.readRecentLogs,
}));
vi.mock("@/lib/store", () => ({
  storeEnabled: () => true, writeMetric: mocks.writeMetric, writeLogs: mocks.writeLogs, pruneOld: vi.fn(), writeReplayObservation: mocks.writeReplayObservation,
}));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  for (const name of ["__switchyardCollector", "__switchyardWatch", "__switchyardSystem"]) delete (globalThis as Record<string, unknown>)[name];
  vi.stubEnv("DOKPLOY_EMAIL", "collector@example.test");
  vi.stubEnv("DOKPLOY_PASSWORD", "collector-test-password");
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "collector-isolation-test-secret");
  vi.stubEnv("SWITCHYARD_ALERTS", "off");
  vi.stubEnv("SWITCHYARD_COLLECT_INTERVAL_MS", "20000");
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.cookies.mockRejectedValue(new Error("No request context"));
  mocks.fetch.mockImplementation(async (url: string, init: RequestInit) => {
    if (url.endsWith("/api/auth/sign-in/email")) {
      return new Response("{}", { headers: { "set-cookie": "dokploy=collector; Path=/; HttpOnly" } });
    }
    expect(new Headers(init.headers).get("cookie")).toBe("dokploy=collector");
    if (url.endsWith("/api/project.all")) return Response.json([]);
    throw new Error("Unexpected backend request");
  });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe("explicit collector session", () => {
  it.each(["DOKPLOY_EMAIL", "DOKPLOY_PASSWORD"])("reports disabled collection without %s and never borrows a user's session", async (missing) => {
    vi.stubEnv(missing, "");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ensureCollector } = await import("./collector");
    ensureCollector();
    ensureCollector();
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("DOKPLOY_EMAIL and DOKPLOY_PASSWORD"));
    expect(mocks.cookies).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.sampleStatsOnce).not.toHaveBeenCalled();
    expect(mocks.readRecentLogs).not.toHaveBeenCalled();
  });

  it("loads a workspace without a user request, and never falls back to it on the user path", async () => {
    const { withSystemSession, loadWorkspace, request } = await import("./dokploy");
    expect(await withSystemSession(() => loadWorkspace({ includeRuntime: false })))
      .toEqual({ services: [], projects: [] });
    expect(mocks.cookies).not.toHaveBeenCalled();
    mocks.fetch.mockClear();
    await expect(request("project.all")).rejects.toThrow("No request context");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("keeps API validation on the supplied user cookie even inside a collector context", async () => {
    const { withSystemSession, verifySessionForRequest } = await import("./dokploy");
    const { sealSession } = await import("./session");
    const token = sealSession({ dokployCookie: "dokploy=user", email: "user@example.test" });
    await withSystemSession(async () => {
      mocks.fetch.mockClear();
      const forged = new Request("http://dashboard.test", { headers: { cookie: "switchyard_session=x" } });
      await expect(verifySessionForRequest(forged)).rejects.toMatchObject({ status: 401 });
      expect(mocks.fetch).not.toHaveBeenCalled();
      mocks.fetch.mockImplementation(async (_url, init: RequestInit) => {
        expect(new Headers(init.headers).get("cookie")).toBe("dokploy=user");
        return Response.json([]);
      });
      await verifySessionForRequest(new Request("http://dashboard.test", { headers: { cookie: `switchyard_session=${token}` } }));
      expect(mocks.fetch).toHaveBeenCalledTimes(1);
    });
  });

  it("clears a revoked collector session and signs in again on the next tick", async () => {
    const { withSystemSession, loadWorkspace } = await import("./dokploy");
    await withSystemSession(() => loadWorkspace({ includeRuntime: false }));
    mocks.fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(withSystemSession(() => loadWorkspace({ includeRuntime: false })))
      .rejects.toMatchObject({ status: 401 });
    await withSystemSession(() => loadWorkspace({ includeRuntime: false }));
    expect(mocks.fetch.mock.calls.filter(([url]) => url.endsWith("/api/auth/sign-in/email"))).toHaveLength(2);
    expect(mocks.cookies).not.toHaveBeenCalled();
  });

  it.each(["agent", "workspace"])("starts one redacting collector across bundles with %s first", async (first) => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/api/auth/sign-in/email")) {
        return new Response("{}", { headers: { "set-cookie": "dokploy=collector; Path=/" } });
      }
      return url.endsWith("/api/project.all")
        ? Response.json([{ projectId: "system", name: "system", environments: [{ environmentId: "env", name: "env", applications: [{ applicationId: "app" }] }] }])
        : Response.json({ appName: "system-app", serverId: null, env: "TOKEN=private-secret" });
    });
    const ts = Date.now();
    mocks.sampleStatsOnce.mockResolvedValue({ ts, cpu: 2, memUsed: 4, memLimit: 10, memPct: 40 });
    mocks.readRecentLogs.mockResolvedValue([{ ts, text: "Error private-secret" }]);
    mocks.writeReplayObservation.mockResolvedValue(undefined);
    const start = async (agent: boolean) => (agent ? await import("./collector") : await import("@/lib/collector")).ensureCollector();
    await start(first === "agent");
    vi.resetModules();
    await start(first !== "agent");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(mocks.sampleStatsOnce).toHaveBeenCalledTimes(2);
    expect(mocks.writeMetric).toHaveBeenCalledTimes(2);
    expect(mocks.writeReplayObservation).toHaveBeenCalledTimes(2);
    expect(mocks.writeLogs).toHaveBeenCalledExactlyOnceWith("system-app", [{ ts, text: "Error ***" }]);
    expect(mocks.cookies).not.toHaveBeenCalled();
    vi.clearAllTimers();
  });
});
