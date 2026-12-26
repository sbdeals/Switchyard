import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(), cookies: vi.fn(), runtime: vi.fn(), storeEnabled: vi.fn(), query: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: mocks.cookies }));
vi.mock("../store", () => ({ storeEnabled: mocks.storeEnabled, queryReplayObservations: mocks.query }));
vi.mock("../docker", () => ({
  listRuntimeStates: mocks.runtime,
  deriveSwarmRuntime: () => ({ health: "running", running: 1, total: 1 }),
}));

import { GET } from "../../app/api/projects/replay/route";
import { loadWorkspace } from "../dokploy";
import { sealSession, SESSION_MAX_AGE } from "../session";
import { REPLAY_SERVICE_LIMIT } from "./types";

const now = Date.UTC(2026, 11, 25, 10);
const query = "projectId=p&environmentId=e&range=1h";
const sample = { id: "app", ts: now - 1, health: "running", running: 2, total: 2, cpu: 122, memory: 66, errors: 0, samples: 3 };
const sensitive = "sensitive-sentinel";
const kinds = ["application", "compose", "postgres", "mysql", "mariadb", "mongo", "redis"];

function token(user = "alice", iat = now) {
  return sealSession({ dokployCookie: `dokploy=${user}`, email: user + "@example.test", iat });
}

function read(params = query, cookie = token(), signal?: AbortSignal) {
  return GET(new Request(`http://dashboard.test/api/projects/replay?${params}`, {
    headers: cookie ? { cookie: `switchyard_session=${cookie}` } : {}, signal,
  }));
}

function tree(services: Record<string, unknown> = { applications: [{ applicationId: "app" }] }) {
  return [{
    projectId: "p", env: sensitive, environments: [
      { environmentId: "e", ...services },
      { environmentId: "other", applications: [{ applicationId: "sibling" }] },
    ],
  }, { projectId: "other", environments: [{ environmentId: "elsewhere" }] }];
}

function detail(id: string, kind: string, serverId: string | null = null) {
  return { [kind + "Id"]: id, appName: `${id}-${sensitive}`, serverId, projectId: "p", environmentId: "e",
    env: sensitive, databasePassword: sensitive, deployments: [{ description: sensitive }] };
}

function expectNoHistoryAccess() {
  expect(mocks.storeEnabled).not.toHaveBeenCalled();
  expect(mocks.query).not.toHaveBeenCalled();
  expect(mocks.runtime).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "replay-test");
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.cookies.mockRejectedValue(new Error("Ambient cookies must not be used"));
  mocks.storeEnabled.mockReturnValue(true);
  mocks.query.mockResolvedValue([sample]);
  mocks.fetch.mockImplementation(async (url: string, init: RequestInit) => {
    const user = new Headers(init.headers).get("cookie");
    if (url.endsWith("/api/project.all")) return Response.json(user === "dokploy=alice" ? tree() : []);
    const { searchParams, pathname } = new URL(url);
    const kind = pathname.slice("/api/".length).split(".")[0];
    const id = searchParams.get(kind + "Id");
    if (!id) throw new Error("Unexpected Dokploy request");
    return Response.json(detail(id, kind));
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("Replay history authorization", () => {
  it("returns only observation fields for a freshly authorized target", async () => {
    mocks.query.mockResolvedValue([{ ...sample, appName: sensitive, text: sensitive }, { ...sample, id: "sibling" }]);
    const response = await read();
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ range: "1h", until: now, store: "ready", observations: [sample] });
    expect(mocks.fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(["/api/project.all", "/api/application.one"]);
    for (const [, init] of mocks.fetch.mock.calls) {
      expect(init.headers.Cookie).toBe("dokploy=alice");
      expect(init.cache).toBe("no-store");
      expect(init.method).toBe("GET");
    }
    expect(mocks.query).toHaveBeenCalledExactlyOnceWith([
      { projectId: "p", environmentId: "e", kind: "application", id: "app", appName: "app-" + sensitive },
    ], "1h", now);
    expect(mocks.storeEnabled.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.fetch.mock.invocationCallOrder[1]);
    expect(mocks.cookies).not.toHaveBeenCalled();
    expect(mocks.runtime).not.toHaveBeenCalled();
  });

  it("scopes every service kind and bounds parallel detail lookups", async () => {
    const entries = Object.fromEntries(kinds.map((kind) =>
      [kind === "application" ? "applications" : kind, [{ [kind + "Id"]: kind }]]));
    let active = 0, peak = 0;
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/project.all")) return Response.json(tree(entries));
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      const kind = new URL(url).pathname.slice("/api/".length).split(".")[0];
      return Response.json(detail(kind, kind));
    });
    mocks.query.mockResolvedValue([]);
    expect((await read()).status).toBe(200);
    expect(mocks.query.mock.calls[0][0]).toEqual(kinds.map((kind) => ({
      id: kind, kind, appName: kind + "-" + sensitive, projectId: "p", environmentId: "e",
    })));
    expect(peak).toBe(4);
  });

  it.each(["", "forged", "%ZZ", "expired"])("rejects a missing or invalid session '%s' even on a warm server", async (cookie) => {
    expect((await read()).status).toBe(200);
    vi.clearAllMocks();
    const response = await read(query, cookie === "expired" ? token("alice", now - SESSION_MAX_AGE * 1000) : cookie);
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.fetch).not.toHaveBeenCalled();
    expectNoHistoryAccess();
  });

  it.each(["bob", "removed", "expired", "cross-project", "cross-environment"])("revalidates the tree on every request (%s)", async (reason) => {
    const alice = token();
    expect((await read(query, alice)).status).toBe(200);
    vi.clearAllMocks();
    if (reason === "removed") mocks.fetch.mockResolvedValueOnce(Response.json([]));
    if (reason === "expired") mocks.fetch.mockResolvedValueOnce(new Response(sensitive, { status: 401 }));
    const params = reason === "cross-project" ? query.replace("projectId=p", "projectId=other")
      : reason === "cross-environment" ? query.replace("environmentId=e", "environmentId=elsewhere") : query;
    const response = await read(params, reason === "bob" ? token("bob") : alice);
    expect(response.status).toBe(reason === "expired" ? 401 : 403);
    expect(await response.text()).not.toContain(sensitive);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expectNoHistoryAccess();
  });

  it.each([401, 403, 503])("stops on detail HTTP %i without leaking error bodies", async (status) => {
    mocks.fetch.mockResolvedValueOnce(Response.json(tree())).mockResolvedValueOnce(new Response(sensitive, { status }));
    const response = await read();
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.text()).not.toContain(sensitive);
    expectNoHistoryAccess();
  });

  it("cancels siblings when a service disappears during authorization", async () => {
    const aborted = vi.fn();
    mocks.fetch.mockResolvedValueOnce(Response.json(tree({
      applications: [{ applicationId: "removed" }, { applicationId: "other" }],
    }))).mockResolvedValueOnce(new Response(sensitive, { status: 404 }))
      .mockImplementationOnce((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          aborted();
          reject(new Error("cancelled"));
        });
      }));
    const response = await read();
    expect(response.status).toBe(403);
    expect(aborted).toHaveBeenCalledOnce();
    expectNoHistoryAccess();
  });

  it.each([
    { applicationId: "sibling" }, { applicationId: undefined, composeId: "app" },
    { environmentId: "other" }, { projectId: "other" },
    { environment: { environmentId: "other" } },
    { environment: { projectId: "other" } },
    { environment: { project: { projectId: "other" } } },
  ])("denies a mismatched service detail %j", async (mismatch) => {
    mocks.fetch.mockResolvedValueOnce(Response.json(tree()))
      .mockResolvedValueOnce(Response.json({ ...detail("app", "application"), ...mismatch }));
    expect((await read()).status).toBe(403);
    expectNoHistoryAccess();
  });

  it.each([
    ["wrong parent project", tree({ projectId: "other" })],
    ["wrong service environment", tree({ applications: [{ applicationId: "app", environmentId: "other" }] })],
    ["duplicate project", [...tree(), { projectId: "p", environments: [] }]],
    ["duplicate environment", [...tree(), { projectId: "another", environments: [{ environmentId: "e" }] }]],
    ["service in two environments", tree({ applications: [{ applicationId: "sibling" }] })],
    ["ambiguous service ID across kinds", tree({ redis: [{ redisId: "sibling" }] })],
  ])("denies %s before detail reads", async (_reason, inventory) => {
    mocks.fetch.mockResolvedValueOnce(Response.json(inventory));
    const response = await read();
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain(sensitive);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expectNoHistoryAccess();
  });

  it("fails closed on malformed or ambiguous inventory", async () => {
    for (const [bad, status] of [
      [{}, 503], [tree({ applications: "invalid" }), 503],
      [[...tree(), ...tree()], 403],
      [tree({ applications: [{ applicationId: "app" }], redis: [{ redisId: "app" }] }), 403],
      [tree({ redis: [{ redisId: "../" }] }), 403],
    ] as const) {
      mocks.fetch.mockResolvedValueOnce(Response.json(bad));
      expect((await read()).status).toBe(status);
      expectNoHistoryAccess();
    }
  });

  it("never reads historical rows for remote, unknown and unconfigured targets", async () => {
    for (const overrides of [{ serverId: "remote" }, { serverId: undefined }, { appName: "" }]) {
      mocks.fetch.mockResolvedValueOnce(Response.json(tree()))
        .mockResolvedValueOnce(Response.json({ ...detail("app", "application"), ...overrides }));
      expect(await (await read()).json()).toMatchObject({ observations: [] });
      expect(mocks.query).not.toHaveBeenCalled();
    }
  });
});

describe("Replay history bounds and availability", () => {
  it.each(["", "projectId=p&environmentId=e", "range=1h", query + "&range=30m", query + "&app=other",
    query.replace("1h", "__proto__"), query.replace("1h", "10d"), query.replace("=e&", "=%00&"),
    query.replace("=p&", "=../&"), query.replace("=p&", "=" + "x".repeat(129) + "&")])("rejects invalid queries %s", async (params) => {
    const response = await read(params);
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.fetch).not.toHaveBeenCalled();
    expectNoHistoryAccess();
  });

  it("rejects an oversized environment before resolving any detail", async () => {
    const applications = Array.from({ length: REPLAY_SERVICE_LIMIT + 1 }, (_, i) => ({ applicationId: "app" + i }));
    mocks.fetch.mockResolvedValueOnce(Response.json(tree({ applications })));
    const response = await read();
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: "too_large" });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expectNoHistoryAccess();
  });

  it("distinguishes absent storage, unavailable history and no samples", async () => {
    mocks.storeEnabled.mockReturnValueOnce(false);
    expect(await (await read()).json()).toMatchObject({ store: "off", observations: [] });
    expect(mocks.query).not.toHaveBeenCalled();
    mocks.query.mockResolvedValueOnce(null).mockResolvedValueOnce([]);
    for (const store of ["unavailable", "ready"]) {
      expect(await (await read()).json()).toMatchObject({ store, observations: [] });
    }
  });

  it("propagates cancellation and never continues into storage", async () => {
    const controller = new AbortController();
    mocks.fetch.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      controller.abort();
      expect(init.signal?.aborted).toBe(true);
      return Response.json(tree());
    });
    expect((await read(query, token(), controller.signal)).status).toBe(503);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expectNoHistoryAccess();
  });

  it("only dates observed runtime snapshots and preserves unknown database locality", async () => {
    mocks.cookies.mockResolvedValue({ get: () => ({ value: token() }) });
    const database = [{ projectId: "p", name: "Shop", environments: [
      { environmentId: "e", name: "production", postgres: [{ postgresId: "db" }] },
    ] }];
    const local = detail("db", "postgres");
    mocks.fetch.mockResolvedValueOnce(Response.json(database)).mockResolvedValueOnce(Response.json(local))
      .mockResolvedValueOnce(Response.json(database)).mockResolvedValueOnce(Response.json({ ...local, serverId: undefined }));
    mocks.runtime.mockResolvedValueOnce({ swarm: new Map([["db-" + sensitive, ["running"]]]) })
      .mockRejectedValueOnce(new Error("Docker unavailable"));
    const first = (await loadWorkspace()).services[0];
    expect(first.serverId).toBeNull();
    expect(first.runtimeObservedAt).toBe(now);
    const next = (await loadWorkspace()).services[0];
    expect(next.serverId).toBeUndefined();
    expect(next.runtimeObservedAt).toBeUndefined();
    expect(next.runtime).toBeUndefined();
  });
});
