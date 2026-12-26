import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/services/health-check/route";
import { DEFAULT_HEALTH_CHECK } from "./health-checks";
import { HEALTH_CHECK_NAMESPACE, runDueHealthChecks } from "./health-checks-server";
import { listScopes, readState } from "./platform/state";
import { sealSession } from "./session";

const mocks = vi.hoisted(() => {
  vi.stubEnv("DOKPLOY_EMAIL", "collector@example.test");
  vi.stubEnv("DOKPLOY_PASSWORD", "collector-pass");
  return {
    fetch: vi.fn(), request: vi.fn(), swarm: vi.fn(), tasks: vi.fn(), update: vi.fn(), emit: vi.fn(),
  };
});
vi.mock("server-only", () => ({}));
vi.mock("./docker", () => ({}));
vi.mock("./project-webhooks", () => ({ emitProjectWebhook: mocks.emit }));
vi.mock("node:http", async (original) => ({ ...await original<typeof import("node:http")>(), request: mocks.request }));
vi.mock("dockerode", () => ({ default: class {
  listTasks = mocks.tasks;
  getService() { return { inspect: mocks.swarm, update: mocks.update }; }
} }));

const origin = "https://dashboard.test";
const url = origin + "/api/services/health-check";
const app = "shop-web";
const serviceId = "web";
const project = { projectId: "shop", organizationId: "org",
  environments: [{ environmentId: "prod", applications: [{ applicationId: serviceId }] }] };
const detail = { applicationId: serviceId, appName: app, serverId: null, environmentId: "prod",
  applicationStatus: "done", env: "PORT=8080\nPASSWORD=private" };
const swarm = { ID: "swarm1", Version: { Index: 10 }, Spec: { Name: app, Mode: { Replicated: { Replicas: 2 } },
  TaskTemplate: { ForceUpdate: 1, ContainerSpec: { Image: "registry/image", Env: ["KEY=private"] } } } };
const config = { ...DEFAULT_HEALTH_CHECK, policy: "restart", failureThreshold: 1, intervalSec: 15 };
const post = (action: string, patch: object = {}) => POST(request({ serviceId, app, action,
  config: action === "disable" ? undefined : config, ...patch }));
const get = () => GET(request());
let role: string;
let moved: boolean;
let status: number;
let scopes: string[];
let cookie: string;
function request(body?: object) {
  return new Request(body ? url : url + "?serviceId=web&app=shop-web", {
    method: body ? "POST" : "GET", headers: { cookie, origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function task(address = "10.1.0.5", id = swarm.ID, network = "dokploy-network") {
  return { ServiceID: id, DesiredState: "running", Status: { State: "running" },
    NetworksAttachments: [{ Network: { Spec: { Name: network } }, Addresses: [address + "/24"] }] };
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "health-test");
  vi.stubEnv("SWITCHYARD_STORE_URL", "");
  vi.stubEnv("DOKPLOY_URL", "http://dokploy.test/" + crypto.randomUUID());
  scopes = await listScopes(HEALTH_CHECK_NAMESPACE);
  role = "owner";
  status = 503;
  moved = false;
  cookie = "switchyard_session=" + sealSession({ dokployCookie: "session=user", email: "user@example.test" });
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.fetch.mockImplementation(async (input: string, init: RequestInit) => {
    if (input.endsWith("sign-in/email")) return new Response("{}", { headers: { "set-cookie": "session=collector" } });
    const auth = new Headers(init.headers).get("cookie");
    expect(auth === "session=user" || auth === "session=collector").toBe(true);
    expect(init.method).toBe("GET");
    if (input.endsWith("/user.get")) return Response.json({ role, organizationId: "org" });
    if (input.endsWith("/project.all")) return Response.json(moved ? [{ ...project, projectId: "other" }] : [project]);
    if (input.endsWith("/application.one?applicationId=web")) return Response.json(detail);
    throw new Error("Unexpected call");
  });
  mocks.swarm.mockResolvedValue(swarm);
  mocks.tasks.mockResolvedValue([task()]);
  mocks.request.mockImplementation((_options: unknown, done: (res: object) => void) => ({
    once: vi.fn(), end: () => done({ statusCode: status, headers: { location: "http://metadata/" }, destroy: vi.fn() }),
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function save() {
  const response = await post("save");
  expect(response.status).toBe(200);
  const fresh = (await listScopes(HEALTH_CHECK_NAMESPACE)).filter(scope => !scopes.includes(scope));
  expect(fresh).toHaveLength(1);
  return fresh[0];
}

describe("application liveness API", () => {
  it("rejects forged, revoked, cross-origin, unowned and unauthorized requests before Docker access", async () => {
    const other = request({ app, action: "save", serviceId, config });
    other.headers.set("origin", "https://other.test");
    expect((await POST(other)).status).toBe(403);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect((await post("probe", { serviceId: "other" })).status).toBe(403);
    expect((await post("probe", { app: "other" })).status).toBe(403);
    role = "editor";
    expect((await post("save")).status).toBe(403);
    role = "member";
    expect((await post("probe")).status).toBe(403);
    mocks.fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect((await get()).status).toBe(401);
    cookie = "switchyard_session=forged";
    expect((await get()).status).toBe(401);
    expect((await post("probe")).status).toBe(401);
    expect(mocks.swarm).not.toHaveBeenCalled();
  });

  it("rejects endpoint overrides and paths that could select a host", async () => {
    for (const patch of [{ url: "http://evil" }, { config: { ...config, host: "evil" } },
      { config: { ...config, path: "//evil" } }]) {
      expect((await post("probe", patch)).status).toBe(400);
    }
    expect(mocks.swarm).not.toHaveBeenCalled();
  });

  it("pins GET to a matching private Docker task, never follows redirects or persists manual failures", async () => {
    role = "editor";
    status = 302;
    const response = await post("probe");
    expect(await response.json()).toEqual({ ok: false, at: expect.any(Number), status, latencyMs: expect.any(Number) });
    expect(mocks.request).toHaveBeenCalledExactlyOnceWith({
      hostname: "10.1.0.5", method: "GET", port: 8080, agent: false, signal: expect.any(AbortSignal), path: "/health",
    }, expect.any(Function));
    expect(await (await get()).json()).toMatchObject({ config: null, last: null });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.emit).not.toHaveBeenCalled();
    expect(mocks.fetch.mock.calls.every(([, init]) => init.headers.Cookie === "session=user")).toBe(true);
  });

  it("blocks metadata, public, loopback, wrong service, wrong network and recreated Swarm identities", async () => {
    for (const unsafe of [task("169.254.169.254"), task("127.0.0.1"), task("8.8.8.8"),
      task("10.0.0.1", "other"), task("10.0.0.1", swarm.ID, "other")]) {
      mocks.tasks.mockResolvedValueOnce([unsafe]);
      expect((await post("probe")).status).toBe(409);
    }
    const scope = await save();
    mocks.swarm.mockResolvedValueOnce({ ...swarm, ID: "different" });
    await runDueHealthChecks(scope);
    expect(mocks.request).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(await (await get()).json()).toMatchObject({ paused: true });
  });

  it("leases each interval once, emits one alert per outage, and restarts the observed version only", async () => {
    const scope = await save();
    await Promise.all([runDueHealthChecks(scope), runDueHealthChecks(scope)]);
    expect(mocks.request).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(15_000);
    await runDueHealthChecks(scope);
    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(mocks.emit).toHaveBeenCalledExactlyOnceWith("shop", "health.alert",
      { serviceId, environmentId: "prod", status: 503, occurredAt: expect.any(Number) }, "org");
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith({
      _query: { version: 10 }, abortSignal: expect.any(AbortSignal),
      _body: { ...swarm.Spec, TaskTemplate: { ...swarm.Spec.TaskTemplate, ForceUpdate: 2 } },
    });
    expect(await (await get()).json()).toMatchObject({ failures: 2, last: { status: 503 }, restart: "requested" });
    const stored = await readState(HEALTH_CHECK_NAMESPACE, scope, () => null);
    expect(JSON.stringify(stored)).not.toMatch(/private|session=|10\.1\.0\.5|collector-pass/);
    status = 204;
    vi.advanceTimersByTime(15_000);
    await runDueHealthChecks(scope);
    expect(await (await get()).json()).toMatchObject({ failures: 0, last: { ok: true }, restart: null });
    expect((await post("disable")).status).toBe(200);
    vi.advanceTimersByTime(15_000);
    await runDueHealthChecks(scope);
    expect(mocks.request).toHaveBeenCalledTimes(3);
  });

  it("does not recover a paused rollout or a service scaled to zero", async () => {
    const scope = await save();
    mocks.swarm.mockResolvedValueOnce({ ...swarm, UpdateStatus: { State: "updating" } });
    await runDueHealthChecks(scope);
    expect(await (await get()).json()).toMatchObject({ restart: "skipped" });
    expect(mocks.update).not.toHaveBeenCalled();
    await post("save");
    mocks.swarm.mockResolvedValueOnce({ ...swarm, Spec: { ...swarm.Spec, Mode: { Replicated: { Replicas: 0 } } } });
    await runDueHealthChecks(scope);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("discards work when the monitor was disabled while a probe was in flight", async () => {
    const scope = await save();
    let finish!: () => void;
    mocks.request.mockImplementationOnce((_options: unknown, done: (res: object) => void) => ({
      once: vi.fn(), end: () => { finish = () => done({ statusCode: 500, destroy: vi.fn() }); },
    }));
    const running = runDueHealthChecks(scope);
    await vi.waitFor(() => expect(finish).toBeDefined());
    expect((await post("disable")).status).toBe(200);
    finish();
    await running;
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.emit).not.toHaveBeenCalled();
    expect(await (await get()).json()).toMatchObject({ config: null, last: null });
  });

  it("revalidates project scope on every run and leaves a moved application untouched", async () => {
    const scope = await save();
    moved = true;
    await runDueHealthChecks(scope);
    expect(mocks.request).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.emit).not.toHaveBeenCalled();
    expect(await (await get()).json()).toMatchObject({ config: null });
  });
});
