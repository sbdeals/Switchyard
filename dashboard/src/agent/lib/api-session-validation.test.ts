import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(), cookie: "",
  docker: {
    runExec: vi.fn(), followLogs: vi.fn(), readRecentLogs: vi.fn(), readServiceStats: vi.fn(),
    listRuntimeStates: vi.fn(),
  },
  store: { queryLogs: vi.fn(), queryMetrics: vi.fn(), storeEnabled: vi.fn(), storeAvailable: vi.fn() },
  postgres: { listTargets: vi.fn(), resolveTarget: vi.fn(), listTables: vi.fn(), fetchRows: vi.fn(), runUserQuery: vi.fn() },
  http: vi.fn(), tags: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: mocks.cookie }) }) }));
vi.mock("./docker", () => mocks.docker);
vi.mock("@/lib/docker", () => mocks.docker);
vi.mock("./store", () => mocks.store);
vi.mock("./postgres", () => mocks.postgres);
vi.mock("@/lib/postgres", () => mocks.postgres);
vi.mock("./traefik-metrics", () => ({ getHttpMetrics: mocks.http }));
vi.mock("./image-tags", () => ({ getImageTags: mocks.tags }));
vi.mock("./environment-duplicate-server", () => ({
  duplicateOptions: (options: unknown) => options,
  duplicateError: () => "Unavailable",
  executeEnvironmentDuplicate: vi.fn(),
}));

import { sealSession, SESSION_MAX_AGE } from "./session";
import { SESSION_EXPIRED_MESSAGE } from "./action-call";
import { knownAppNamesForRequest, request as dokployRequest } from "./dokploy";
import { GET as workspace } from "@/app/api/agent/workspace/route";
import { POST as exec } from "@/app/api/agent/services/exec/route";
import { GET as logs } from "@/app/api/agent/services/logs/route";
import { GET as download } from "@/app/api/agent/services/logs/download/route";
import { POST as postgres } from "@/app/api/agent/services/postgres/route";
import { GET as httpMetrics } from "@/app/api/agent/services/http-metrics/route";
import { GET as history } from "@/app/api/agent/services/metrics/history/route";
import { GET as metrics } from "@/app/api/agent/services/metrics/route";
import { GET as imageTags } from "@/app/api/agent/images/tags/route";
import { POST as duplicate } from "@/app/api/agent/environments/duplicate/route";
import { executeEnvironmentDuplicate } from "./environment-duplicate-server";

const effectMocks = [
  ...Object.values(mocks.docker), ...Object.values(mocks.store), ...Object.values(mocks.postgres),
  mocks.http, mocks.tags, executeEnvironmentDuplicate,
];
const tree = (user: string) => [{
  projectId: `${user}-project`, name: user,
  environments: [{ environmentId: `${user}-env`, name: "production", applications: [{ applicationId: `${user}-id` }] }],
}];
function token(user = "alice", iat = Date.now()) {
  return sealSession({ dokployCookie: `dokploy=${user}`, email: `${user}@example.test`, iat });
}
function req(path: string, cookie: string | undefined, body?: unknown): Request {
  return new Request(`http://dashboard.test/api/agent/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(cookie === undefined ? {} : { cookie: `switchyard_session=${cookie}` }),
      origin: "http://dashboard.test", host: "dashboard.test", "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

type RouteCase = { name: string; handler: (request: Request) => Promise<Response>; body?: unknown; scoped?: boolean };
const appRoutes: RouteCase[] = [
  { name: "services/exec", handler: exec, body: { app: "alice-app", command: "echo test" }, scoped: true },
  { name: "services/logs?app=alice-app", handler: logs, scoped: true },
  { name: "services/logs/download?app=alice-app", handler: download, scoped: true },
  { name: "services/postgres", handler: postgres, body: { app: "alice-app", op: "targets" }, scoped: true },
  { name: "services/http-metrics?app=alice-app", handler: httpMetrics, scoped: true },
  { name: "services/metrics/history?app=alice-app", handler: history, scoped: true },
  { name: "services/metrics?app=alice-app", handler: metrics, scoped: true },
];
// These have no app selector; access requires any verified session.
const accountRoutes: RouteCase[] = [
  { name: "images/tags?image=nginx", handler: imageTags },
];
const duplicateRoute: RouteCase = {
  name: "environments/duplicate", handler: duplicate, scoped: true,
  body: { options: { projectId: "alice-project", sourceEnvironmentId: "alice-env", name: "copy" }, fingerprint: "a".repeat(64) },
};
async function invoke(route: RouteCase, cookie: string | undefined) {
  mocks.cookie = cookie ?? "";
  const response = await route.handler(req(route.name, cookie, route.body));
  // Finish each request before the next. A live log only ends when nobody looks any more.
  if (response.status === 200) await (route.handler === logs ? response.body!.cancel() : response.text());
  return response;
}
async function warm(route: RouteCase) {
  expect((await invoke(route, token())).status).toBe(200);
  expect(mocks.fetch).toHaveBeenCalled();
  vi.clearAllMocks();
}
function expectNoEffects() {
  for (const mock of effectMocks) expect(mock).not.toHaveBeenCalled();
}

let testNow = Date.now();
beforeEach(() => {
  vi.resetAllMocks();
  // Keep tests independent while exercising the real module-level name cache.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(testNow += 31_000);
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "api-auth-test-secret");
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.fetch.mockImplementation(async (url: string, init: RequestInit) => {
    const cookie = new Headers(init.headers).get("cookie");
    if (cookie !== "dokploy=alice" && cookie !== "dokploy=bob") throw new Error("Unexpected credentials");
    const user = cookie.slice("dokploy=".length);
    if (url.endsWith("/api/user.get")) return Response.json({ role: "editor" });
    if (url.endsWith("/api/project.all")) return Response.json(tree(user));
    if (url.endsWith(`/api/application.one?applicationId=${user}-id`)) {
      return Response.json({ applicationId: `${user}-id`, appName: `${user}-app`, serverId: null, name: user });
    }
    throw new Error(`Unexpected Dokploy request: ${url}`);
  });
  mocks.docker.runExec.mockResolvedValue({ stdout: "test", stderr: "", exitCode: 0, truncated: false });
  mocks.docker.followLogs.mockReturnValue(() => {});
  mocks.docker.readRecentLogs.mockResolvedValue([{ ts: 1, text: "log" }]);
  mocks.docker.readServiceStats.mockResolvedValue({ sample: null, status: "not-running", containers: 0 });
  mocks.store.queryLogs.mockResolvedValue([]);
  mocks.store.queryMetrics.mockResolvedValue([]);
  mocks.store.storeEnabled.mockReturnValue(true);
  mocks.store.storeAvailable.mockReturnValue(true);
  mocks.postgres.listTargets.mockResolvedValue([]);
  mocks.http.mockReturnValue({ available: true, points: [] });
  mocks.tags.mockResolvedValue({ tags: [], available: true });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe.each([...appRoutes, ...accountRoutes, duplicateRoute])("$name ($body)", (route) => {
  it.each([undefined, "x", "garbage"])("rejects absent/forged %s after a successful owner request, without backend or side effects", async (cookie) => {
    await warm(route);
    const response = await invoke(route, cookie);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: SESSION_EXPIRED_MESSAGE, code: "unauthenticated" });
    expect(mocks.fetch).not.toHaveBeenCalled();
    expectNoEffects();
  });

  it("rejects expired sealed sessions after warming, before contacting Dokploy", async () => {
    await warm(route);
    const response = await invoke(route, token("alice", Date.now() - SESSION_MAX_AGE * 1000));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: SESSION_EXPIRED_MESSAGE, code: "unauthenticated" });
    expect(mocks.fetch).not.toHaveBeenCalled();
    expectNoEffects();
  });

  it("revalidates a revoked Dokploy session even immediately after success", async () => {
    const cookie = token();
    expect((await invoke(route, cookie)).status).toBe(200);
    vi.clearAllMocks();
    mocks.fetch.mockResolvedValue(new Response("revoked", { status: 401 }));
    expect((await invoke(route, cookie)).status).toBe(401);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expectNoEffects();
  });

  it.each(["network", "timeout", "http", "malformed"])("fails closed during Dokploy %s failure after warming", async (failure) => {
    await warm(route);
    if (failure === "network") mocks.fetch.mockRejectedValue(new TypeError("fetch failed"));
    else if (failure === "timeout") mocks.fetch.mockRejectedValue(new DOMException("deadline", "TimeoutError"));
    else if (failure === "http") mocks.fetch.mockResolvedValue(new Response("unavailable", { status: 503 }));
    else mocks.fetch.mockResolvedValue(Response.json(null));
    const response = await invoke(route, token());
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const error = route.handler === exec || route.handler === postgres
      ? "Workspace unavailable." : "Dokploy, the program that runs your apps, doesn't answer right now. Try again in a moment.";
    expect(await response.json()).toEqual({ error, code: "unavailable" });
    expectNoEffects();
  });

  it(route.scoped ? "denies another valid user the warmed owner's app" : "validates a different session with that user's own cookie", async () => {
    await warm(route);
    const response = await invoke(route, token("bob"));
    expect(response.status).toBe(route.scoped ? 403 : 200);
    if (route.scoped) {
      expect(await response.json()).toMatchObject({ error: expect.any(String), code: "forbidden" });
    }
    expect(mocks.fetch).toHaveBeenCalled();
    for (const [, init] of mocks.fetch.mock.calls) expect(new Headers(init.headers).get("cookie")).toBe("dokploy=bob");
    if (route.scoped) expectNoEffects();
  });

  it("preserves successful owner behavior and authenticates before effects", async () => {
    expect((await invoke(route, token())).status).toBe(200);
    const expected = route.handler === exec ? mocks.docker.runExec
      : route.handler === logs ? mocks.docker.followLogs
      : route.handler === download ? mocks.docker.readRecentLogs
      : route.handler === postgres ? mocks.postgres.listTargets
      : route.handler === httpMetrics ? mocks.http
      : route.handler === history ? mocks.store.queryMetrics
      : route.handler === metrics ? mocks.docker.readServiceStats
      : route.handler === imageTags ? mocks.tags
      : executeEnvironmentDuplicate;
    expect(expected).toHaveBeenCalled();
    const authOrder = mocks.fetch.mock.invocationCallOrder[0];
    for (const mock of effectMocks) {
      for (const order of vi.mocked(mock).mock.invocationCallOrder) expect(order).toBeGreaterThan(authOrder);
    }
  });
});

describe("a log that stays open", () => {
  /** What the app writes, and what the page gets to see of it. */
  async function open(...parts: string[]) {
    const pens = parts.map((part) => ({ part, stream: new PassThrough(), close: () => {} }));
    const stop = vi.fn();
    mocks.docker.followLogs.mockImplementation((_app, _tail, join) => { for (const pen of pens) join(pen); return stop; });
    const response = await logs(req("services/logs?app=alice-app", token()));
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let shown = "";
    const read = (async () => { for (let piece = await reader.read(); !piece.done; piece = await reader.read()) shown += piece.value; })();
    const lines = () => [...shown.matchAll(/^data: (.+)$/gm)].map(([, line]) => JSON.parse(line) as { ts: number; text: string; part?: string }).filter(({ text }) => text);
    return { pens: pens.map(({ stream }) => stream), stop, read, lines, end: () => reader.cancel() };
  }
  const turn = () => new Promise(setImmediate);

  it.each([
    ["signed out", () => mocks.fetch.mockResolvedValue(new Response("revoked", { status: 401 }))],
    ["may not see the app any more", () => mocks.fetch.mockResolvedValue(Response.json([]))],
  ])("ends for somebody who %s", async (_what, takeAway) => {
    vi.useRealTimers();
    vi.useFakeTimers();
    vi.setSystemTime(testNow);
    const { pens: [pen], stop, read, lines } = await open("web");
    pen.write("2026-12-26T10:00:00Z one\n");
    await vi.advanceTimersByTimeAsync(65_000);
    pen.write("2026-12-26T10:01:05Z two\n");
    takeAway();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(stop).toHaveBeenCalledOnce();
    pen.write("2026-12-26T10:01:36Z three\n");
    await read;
    expect(lines().map(({ text }) => text)).toEqual(["one", "two"]);
    // Nobody asks for a line that is gone.
    const asked = mocks.fetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(65_000);
    expect(mocks.fetch.mock.calls.length).toBe(asked);
  });

  it("asks Dokploy nothing any more once the page has left", async () => {
    vi.useRealTimers();
    vi.useFakeTimers();
    vi.setSystemTime(testNow);
    const stream = new PassThrough();
    mocks.docker.followLogs.mockImplementation((_app, _tail, join) => { join({ stream, close: () => {} }); return () => { stream.end(); }; });
    await (await logs(req("services/logs?app=alice-app", token()))).body!.cancel();
    const asked = mocks.fetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(65_000);
    expect(mocks.fetch.mock.calls.length).toBe(asked);
  });

  it("shows every part of an app, and goes on when one of them ends", async () => {
    const { pens: [web, worker], stop, lines, end } = await open("web", "worker");
    web.write("2026-12-26T10:00:00Z GET");
    worker.write("2026-12-26T10:00:01Z job done\n");
    web.write(" /cart\n");
    worker.end("2026-12-26T10:00:02Z goodbye");
    await turn();
    web.write("2026-12-26T10:00:03Z GET /\n");
    await turn();
    expect(lines()).toEqual([["01", "job done", "worker"], ["00", "GET /cart", "web"], ["02", "goodbye", "worker"], ["03", "GET /", "web"]]
      .map(([second, text, part]) => ({ ts: Date.parse(`2026-12-26T10:00:${second}Z`), text, part })));
    expect(stop).not.toHaveBeenCalled();
    await end();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("puts a very long line together again, with the time when it was written", async () => {
    const { pens: [pen], lines, end } = await open("web");
    // Docker cuts it every 16 KB, and puts the time in front of each piece.
    const piece = (letter: string) => `2026-12-26T10:00:00.123456789Z ${letter.repeat(16_384)}`;
    for (const letter of "abcdefgh") pen.write(piece(letter));
    pen.write("\n2026-12-26T10:00:01Z next\n");
    await turn();
    const found = lines();
    expect(found.map(({ text }) => text).join("")).toBe([..."abcdefgh"].map((letter) => letter.repeat(16_384)).join("") + "next");
    expect(found.map(({ ts }) => ts)).toEqual([...found.slice(1).map(() => Date.parse("2026-12-26T10:00:00.123Z")), Date.parse("2026-12-26T10:00:01Z")]);
    await end();
  });

  it("reads no more than a slow page takes, and leaves nothing out", async () => {
    const stream = new PassThrough();
    mocks.docker.followLogs.mockImplementation((_app, _tail, join) => { join({ stream, close: () => {} }); return () => {}; });
    const response = await logs(req("services/logs?app=alice-app", token()));
    let written = 0;
    for (let at = 0; at < 200; at++) {
      for (let line = 0; line < 100 && !stream.writableNeedDrain; line++) stream.write(`2026-12-26T10:00:00Z ${String(written++).padStart(100, ".")}\n`);
      await turn();
    }
    expect(written).toBeLessThan(10_000);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let shown = 0, last = "";
    while (shown < written) { last = (await reader.read()).value!; shown += last.match(/"text"/g)?.length ?? 0; }
    expect(last).toContain(`.${written - 1}"`);
    await reader.cancel();
  });
});

describe("request isolation and API/action compatibility", () => {
  it("does not reuse ownership after it is removed from an otherwise valid session", async () => {
    await warm(appRoutes[0]);
    mocks.fetch.mockImplementation(async (url: string) => url.endsWith("/api/user.get") ? Response.json({ role: "editor" }) : Response.json([]));
    expect((await invoke(appRoutes[0], token())).status).toBe(403);
    expectNoEffects();
  });

  it("isolates simultaneous owner lookups, including application, compose and database IDs", async () => {
    mocks.fetch.mockImplementation(async (url: string, init: RequestInit) => {
      const user = new Headers(init.headers).get("cookie")!.slice(8);
      if (url.endsWith("/api/project.all")) return Response.json([{
        projectId: user, environments: [{ environmentId: user, applications: [{ applicationId: `${user}-app` }],
          compose: [{ composeId: `${user}-stack` }], postgres: [{ postgresId: `${user}-db` }] }],
      }]);
      const id = new URL(url).searchParams.values().next().value;
      expect(id).toMatch(new RegExp(`^${user}-`));
      return Response.json({ appName: id, serverId: null });
    });
    const [alice, bob] = await Promise.all(["alice", "bob"].map((user) => knownAppNamesForRequest(req("", token(user)))));
    expect(alice).toEqual(new Set(["alice-app", "alice-stack", "alice-db"]));
    expect(bob).toEqual(new Set(["bob-app", "bob-stack", "bob-db"]));
    expectNoEffects();
  });

  it("does not access the store even when history is disabled until authorization succeeds", async () => {
    await warm(appRoutes[5]);
    mocks.store.storeEnabled.mockReturnValue(false);
    expect((await invoke(appRoutes[5], "x")).status).toBe(401);
    expectNoEffects();
  });

  it.each([401, 503])("fails closed if a service detail lookup returns %s", async (status) => {
    await warm(appRoutes[0]);
    vi.setSystemTime(Date.now() + 30_000);
    mocks.fetch.mockImplementation(async (url: string) => url.endsWith("/api/project.all")
      ? Response.json(tree("alice")) : url.endsWith("/api/user.get") ? Response.json({ role: "editor" }) : new Response("failed", { status }));
    expect((await invoke(appRoutes[0], token())).status).toBe(status);
    expectNoEffects();
  });

  it("converts real authentication redirects at the API boundary but retains them for Server Actions", async () => {
    mocks.cookie = "x";
    expect((await workspace(new Request("http://localhost/api/agent/workspace"))).status).toBe(401);
    await expect(dokployRequest("project.all")).rejects.toMatchObject({ digest: expect.stringContaining(";/login;") });
    mocks.cookie = token();
    mocks.fetch.mockResolvedValue(new Response("expired", { status: 401 }));
    expect((await workspace(new Request("http://localhost/api/agent/workspace"))).status).toBe(401);
    await expect(dokployRequest("project.all")).rejects.toMatchObject({ digest: expect.stringContaining(";/api/session/expired;") });
    expectNoEffects();
  });
});
