import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Machine, PollResponse } from "./types";

vi.mock("server-only", () => ({}));
vi.mock("../docker", () => ({}));

const hour = 3_600_000;
const day = 24 * hour;
const origin = "https://dashboard.test";
const project = { organizationId: "org", projectId: "a", environments: [{ environmentId: "e", projectId: "a" }] };
const machine: Machine = {
  platform: "linux", arch: "arm64", cpus: 8, ramBytes: 8192, freeRamBytes: 4096,
  diskBytes: 65536, freeDiskBytes: 8192, ip: "192.168.12.34", docker: true, models: ["local"], slots: 1,
};
const actor = { role: "admin", organizationId: "org", userId: "operator" } as const;
const system = { ...actor, role: "owner", userId: "system", activeOrganizationId: "org" };

let now: number, dir: string, teamToken: string;
let membership: () => object, listing: () => Promise<unknown>;
let device: { token: string; deviceId: string };
let signIns: number, expireCookie: boolean;
let ensureInventory: typeof import("./refresh").ensureInventory;
let admin: (input?: object) => Promise<Response>;

async function team(token = teamToken) {
  const { deviceRoute } = await import("./api");
  return deviceRoute(new Request(origin + "/api/devices", { headers: { authorization: "Bearer " + token } }));
}

async function poll(): Promise<PollResponse> {
  const { workerRoute } = await import("./api");
  const response = await workerRoute(new Request(origin + "/api/devices/worker", {
    method: "POST", body: JSON.stringify({ action: "poll", machine, reports: [] }),
    headers: { authorization: "Bearer " + device.token, "content-type": "application/json" },
  }));
  if (!response.ok) throw Object.assign(new Error("Poll failed"), { status: response.status });
  return response.json();
}

beforeEach(async () => {
  vi.resetModules();
  dir = await mkdtemp(join(tmpdir(), "inventory-"));
  now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.stubEnv("SWITCHYARD_AGENT_KEY_FILE", join(dir, "key"));
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "inventory-test-secret");
  vi.stubEnv("DOKPLOY_URL", "https://upstream.test");
  vi.stubEnv("DOKPLOY_EMAIL", "system@example.test");
  vi.stubEnv("DOKPLOY_PASSWORD", "test-only-password");
  signIns = 0;
  expireCookie = false;
  membership = () => system;
  listing = async () => [project];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    expect(init.cache).toBe("no-store");
    expect(init.redirect).toBe("error");
    const cookie = new Headers(init.headers).get("cookie");
    if (url.endsWith("/api/auth/sign-in/email")) {
      expect(cookie).toBeNull();
      expect(JSON.parse(String(init.body))).toEqual({ email: "system@example.test", password: "test-only-password" });
      return new Response("{}", { headers: { "set-cookie": "system=" + ++signIns + "; Path=/; HttpOnly" } });
    }
    if (cookie === "dashboard=human") return Response.json(url.endsWith("/user.get") ? actor : [project]);
    expect(cookie).toBe("system=" + signIns);
    if (expireCookie) {
      expireCookie = false;
      return new Response(null, { status: 401 });
    }
    if (url.endsWith("/api/user.get")) return Response.json(membership());
    if (url.endsWith("/api/project.all")) {
      const data = await listing();
      return data instanceof Response ? data : Response.json(data);
    }
    throw new Error("Unexpected upstream request.");
  }));
  ({ ensureInventory } = await import("./refresh"));
  const { manageTeam } = await import("../team/access");
  const { sealSession } = await import("../session");
  const { manage, worker } = await import("./cluster");
  admin = input => manageTeam(new Request(origin + "/api/team", {
    method: input ? "POST" : "GET", body: input && JSON.stringify(input),
    headers: { origin, "content-type": "application/json", cookie: "switchyard_session=" +
      sealSession({ email: "human@example.test", dokployCookie: "dashboard=human" }) },
  }));
  const invitation = await admin({ action: "invite", name: "Agent", role: "operator", projectId: "a", ttlHours: 72 });
  expect(invitation.status).toBe(200);
  teamToken = (await invitation.json()).token;
  const principal = { ...actor, actor: "admin:operator", projects: [{ ...project, name: "A" }] };
  const { code } = await manage(principal, { action: "invite" }) as { code: string };
  device = await worker(code, { action: "join", name: "Computer", machine }, false) as typeof device;
  await manage(principal, { action: "approve", deviceId: device.deviceId, projectIds: ["a"], roles: ["pool", "host"] });
  vi.mocked(fetch).mockClear();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("automatic detached project verification", () => {
  it("keeps leases past the original 24-hour deadline and refreshes a grant after a full idle day", async () => {
    const { manage } = await import("./cluster");
    const cutoff = now + day;
    now = cutoff - 5_000;
    await poll();
    await manage({ role: "admin", actor: "admin:operator", organizationId: "org", projects: [{ projectId: "a", name: "A" }] },
      { action: "run", projectId: "a", task: { kind: "app", image: "nginx:alpine", port: 80 } });
    const [lease] = (await poll()).leases;
    expect(lease.expiresAt).toBeGreaterThan(cutoff);
    now += 10_000;
    expect((await poll()).leases[0].leaseId).toBe(lease.leaseId);
    expect(fetch).toHaveBeenCalledTimes(4);
    now += day;
    expireCookie = true;
    const result = await team();
    expect(result.status).toBe(200);
    expect(signIns).toBe(2);
    // The system check refreshes the membership inventory, never a lapsed placement.
    expect((await result.json()).jobs).toMatchObject([{ status: "cancelled" }]);
    expect((await poll()).leases).toEqual([]);
  });

  it("keeps user and system cookies isolated and shares refreshes across simultaneous callers", async () => {
    const { withVerifiedSession, verifySessionForRequest } = await import("../dokploy");
    const { sealSession } = await import("../session");
    const session = await verifySessionForRequest(new Request(origin, { headers: {
      cookie: "switchyard_session=" + sealSession({ email: "test@example.test", dokployCookie: "dashboard=human" }),
    } }));
    vi.mocked(fetch).mockClear();
    now += 29_999;
    await poll();
    expect(fetch).not.toHaveBeenCalled();
    now++;
    await withVerifiedSession(session, () => Promise.all([
      ensureInventory({ organizationId: "org" }), ensureInventory({ token: device.token }), team(),
    ]));
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(signIns).toBe(1);
  });

  it("authenticates detached credentials before any network request", async () => {
    const { manage } = await import("./cluster");
    await manage({ role: "admin", actor: "admin:operator", organizationId: "org", projects: [] },
      { action: "revoke", deviceId: device.deviceId });
    now += 30_000;
    const corrupt = device.token.slice(0, -1) + (device.token.endsWith("x") ? "y" : "x");
    await expect(ensureInventory({ token: corrupt })).rejects.toMatchObject({ status: 401 });
    await expect(ensureInventory({ token: device.token })).rejects.toMatchObject({ status: 403 });
    expect((await team("sy_team_" + "x".repeat(43))).status).toBe(403);
    now += 72 * hour;
    expect((await team()).status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects ambiguous scope or loss of the system admin role without installing a partial listing", async () => {
    now += 30_000;
    for (const change of [{ role: "member" }, { organizationId: "other" }, { activeOrganizationId: "other" }, { userId: "" }]) {
      membership = () => ({ ...system, ...change });
      expect((await team()).status).toBe(503);
    }
    let reads = 0;
    membership = () => ++reads === 1 ? system : { ...system, role: "viewer" };
    listing = async () => [];
    await expect(poll()).rejects.toMatchObject({ status: 503 });
    membership = () => system;
    for (const tree of [
      null, Response.json([], { status: 206 }), [project, project],
      [{ ...project, organizationId: "other" }], [{ ...project, organizationId: undefined }],
      [{ ...project, projectId: "/a" }], [project, { ...project, projectId: "b" }],
      [{ ...project, environments: [{ projectId: "b", environmentId: "e" }] }],
    ]) {
      listing = async () => tree;
      await expect(poll()).rejects.toMatchObject({ status: 503 });
    }
    listing = async () => [project];
    expect((await team()).status).toBe(200);
  });

  it("permanently fences omitted projects across both ledgers, even if the same ID reappears", async () => {
    const { transaction } = await import("./ledger");
    now += 30_000;
    listing = async () => [];
    await poll();
    expect((await team()).status).toBe(403);
    now += 30_000;
    listing = async () => [project];
    await ensureInventory({ organizationId: "org" });
    expect((await team()).status).toBe(403);
    await transaction({ organizationId: "org" }, state => {
      expect(state.projectIds).toEqual([]);
      expect(state.members[0].device.projectIds).toEqual([]);
      expect(state.retiredProjectIds).toEqual(["a"]);
    });
  });

  it("lets an admin revoke during a slow network read and rechecks before dispatch", async () => {
    const { members } = await (await admin()).json();
    now += 30_000;
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    listing = async () => { started.resolve(); await release.promise; return [project]; };
    const pending = team();
    await started.promise;
    expect((await admin({ action: "revoke", id: members[0].id })).status).toBe(200);
    release.resolve();
    expect((await pending).status).toBe(403);
  });

  it("never extends a temporary team grant or device while a refresh is in flight", async () => {
    const { manage } = await import("./cluster");
    await manage({ role: "admin", actor: "admin:operator", organizationId: "org", projects: [{ projectId: "a", name: "A" }] },
      { action: "configure", deviceId: device.deviceId, projectIds: ["a"], roles: ["pool"], ttlHours: 72 });
    now += 72 * hour - 1;
    listing = async () => { now++; return [project]; };
    const [grant, heartbeat] = await Promise.all([team(), poll().catch(error => error)]);
    expect(grant.status).toBe(403);
    expect(heartbeat.status).toBe(403);
    expect(signIns).toBe(1);
  });
});
