import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(), cookies: vi.fn(), sampleStatsOnce: vi.fn(), readRecentLogs: vi.fn(),
  writeMetric: vi.fn(), writeLogs: vi.fn(), writeReplayObservation: vi.fn(),
  containerHealth: vi.fn(), deriveSwarmRuntime: vi.fn(),
}));
vi.mock("server-only", () => ({}));
// Collector auth/timer tests do not depend on local builder provenance files.
vi.mock("./builder-selection-store", () => ({ readBuilderSelection: async () => undefined }));
vi.mock("next/headers", () => ({ cookies: mocks.cookies }));
vi.mock("./docker", () => ({
  listRuntimeStates: vi.fn(async () => ({ compose: new Map(), swarm: new Map(), swarmReplicas: new Map() })),
  deriveSwarmRuntime: mocks.deriveSwarmRuntime, deriveComposeRuntime: vi.fn(), containerHealth: mocks.containerHealth,
  sampleStatsOnce: mocks.sampleStatsOnce, readRecentLogs: mocks.readRecentLogs,
}));
vi.mock("./store", () => ({
  storeEnabled: () => true, writeMetric: mocks.writeMetric, writeLogs: mocks.writeLogs, pruneOld: vi.fn(),
  writeReplayObservation: mocks.writeReplayObservation,
}));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  delete (globalThis as { __switchyardCollector?: unknown }).__switchyardCollector;
  vi.stubEnv("DOKPLOY_EMAIL", "collector@example.test");
  vi.stubEnv("DOKPLOY_PASSWORD", "collector-test-password");
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "collector-isolation-test-secret");
  vi.stubEnv("SWITCHYARD_ALERTS", "off");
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

  function setupCollector(serverId?: string | null) {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.writeReplayObservation.mockResolvedValue(undefined);
    mocks.fetch.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.endsWith("/api/auth/sign-in/email")) {
        return new Response("{}", { headers: { "set-cookie": "dokploy=collector; Path=/" } });
      }
      expect(new Headers(init.headers).get("cookie")).toBe("dokploy=collector");
      return url.endsWith("/api/project.all")
        ? Response.json([{ projectId: "system", name: "system", environments: [{ environmentId: "env", name: "env", applications: [{ applicationId: "app" }] }] }])
        : Response.json({ appName: "system-app", serverId, env: "TOKEN=private-secret" });
    });
  }

  it("runs actual collector ticks with its own credentials and no request context", async () => {
    setupCollector(null);
    mocks.sampleStatsOnce.mockResolvedValue(null);
    mocks.readRecentLogs.mockResolvedValue([]);
    const { ensureCollector } = await import("./collector");
    ensureCollector();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(mocks.sampleStatsOnce).toHaveBeenCalledWith("system-app");
    expect(mocks.readRecentLogs).toHaveBeenCalledWith("system-app", 100, undefined, expect.any(Function));
    expect(mocks.writeReplayObservation).toHaveBeenCalledTimes(2);
    expect(mocks.cookies).not.toHaveBeenCalled();
    vi.clearAllTimers();
  });

  it("persists scoped Replay evidence from the same Docker calls without log text or secrets", async () => {
    setupCollector(null);
    const ts = Date.now();
    const sample = { ts, cpu: 2.5, memLimit: 10, memPct: 40 };
    const lines = [{ ts, text: "ERROR private-log" }];
    mocks.deriveSwarmRuntime.mockReturnValue({ health: "running", running: 1, total: 1 });
    mocks.sampleStatsOnce.mockResolvedValue(sample);
    mocks.readRecentLogs.mockResolvedValue(lines);
    const { ensureCollector } = await import("./collector");
    ensureCollector();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(mocks.sampleStatsOnce).toHaveBeenCalledTimes(2);
    expect(mocks.readRecentLogs).toHaveBeenCalledTimes(2);
    expect(mocks.writeMetric).toHaveBeenCalledWith("system-app", sample);
    expect(mocks.writeLogs).toHaveBeenCalledExactlyOnceWith("system-app", lines);
    const identity = { id: "app", appName: "system-app", projectId: "system", environmentId: "env", kind: "application" };
    const reading = { id: "app", ts, health: "running", running: 1, total: 1, cpu: 2.5, memory: 40, errors: 1, samples: 1 };
    expect(mocks.writeReplayObservation.mock.calls).toEqual([
      [identity, reading],
      [identity, { ...reading, ts: ts + 20_000, errors: null }],
    ]);
    expect(mocks.cookies).not.toHaveBeenCalled();
  });

  it("keeps stopped-service evidence and alert checks alive through failed reads and a Replay outage", async () => {
    setupCollector(null);
    vi.stubEnv("SWITCHYARD_ALERTS", "on");
    mocks.deriveSwarmRuntime.mockReturnValue({ health: "not-running", running: 0, total: 1, desired: 1 });
    mocks.sampleStatsOnce.mockRejectedValue(new Error("Docker unavailable"));
    mocks.readRecentLogs.mockRejectedValue(new Error("Logs unavailable"));
    mocks.writeReplayObservation.mockRejectedValue(new Error("Replay unavailable"));
    mocks.containerHealth.mockResolvedValue({ running: false, state: null, restartCount: null });
    const { ensureCollector } = await import("./collector");
    ensureCollector();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.writeReplayObservation).toHaveBeenCalledWith(expect.objectContaining({ id: "app" }), {
      id: "app", ts: Date.now(), health: "not-running", running: 0, total: 1,
      cpu: null, memory: null, errors: null, samples: 1,
    });
    expect(mocks.containerHealth).toHaveBeenCalledExactlyOnceWith("system-app");
    expect(mocks.writeMetric).not.toHaveBeenCalled();
    expect(mocks.writeLogs).not.toHaveBeenCalled();
  });

  it.each(["remote", undefined, ""])("does not record local evidence under a remote or unknown service's identity (%s)", async (serverId) => {
    setupCollector(serverId);
    vi.stubEnv("SWITCHYARD_ALERTS", "on");
    mocks.sampleStatsOnce.mockResolvedValue(null);
    mocks.readRecentLogs.mockResolvedValue([]);
    const { ensureCollector } = await import("./collector");
    ensureCollector();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.writeReplayObservation).not.toHaveBeenCalled();
    expect(mocks.sampleStatsOnce).not.toHaveBeenCalled();
    expect(mocks.readRecentLogs).not.toHaveBeenCalled();
    expect(mocks.containerHealth).not.toHaveBeenCalled();
  });

  it("redacts saved and runtime credentials before persisting logs, including ANSI-split values", async () => {
    setupCollector(null);
    mocks.sampleStatsOnce.mockResolvedValue(null);
    const ts = Date.now();
    mocks.readRecentLogs.mockImplementation(async (_app, _tail, _allowed, onSecrets) => {
      onSecrets(["runtime-secret"]);
      return [
        { ts, text: "Error private-secret runtime-\x1b[31msecret Bearer hidden-value" },
        { ts, text: "-----BEGIN PRIVATE KEY-----" },
        { ts, text: "key-body-canary" },
        { ts, text: "-----END PRIVATE KEY-----" },
      ];
    });
    const { ensureCollector } = await import("./collector");
    ensureCollector();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.writeLogs).toHaveBeenCalledExactlyOnceWith("system-app", [
      { ts, text: "Error *** *** Bearer ***" },
      ...Array.from({ length: 3 }, () => ({ ts, text: "[private key redacted]" })),
    ]);
  });

  it("keeps backend failure bodies and credentials out of collector warnings", async () => {
    setupCollector(null);
    mocks.sampleStatsOnce.mockResolvedValue({ ts: Date.now() });
    mocks.writeMetric.mockRejectedValue(new Error("database password canary"));
    const { ensureCollector } = await import("./collector");
    ensureCollector();
    await vi.advanceTimersByTimeAsync(0);
    expect(console.warn).toHaveBeenCalledWith("[collector] service sample unavailable");
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("canary");
  });
});
