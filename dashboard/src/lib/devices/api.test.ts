import { gzipSync } from "node:zlib";
import { POST as relay } from "@/app/api/devices/relay/route";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/devices/route";
import { POST as worker } from "@/app/api/devices/worker/route";
import { GET as teamGet, POST as teamPost } from "@/app/api/team/route";
import { exclusive } from "../metadata-file";
import { retireTeamProject } from "../team/access";
import { sealSession } from "../session";
import { manage, reconcileProjects, restoreProject, retireProject } from "./cluster";
import { deviceModels, runDeviceModel } from "./inference";
import { saveCheckpoint } from "./checkpoint";
import { transaction } from "./ledger";
import { AI_MS, DRAIN_MS, HEARTBEAT_MS } from "./scheduler";
import type { DeviceSnapshot, Lease, Machine, PollResponse, Report, Role } from "./types";

vi.mock("server-only", () => ({}));
vi.mock("../docker", () => ({}));

// Exercise real route handlers, cookie verification, team grants and encrypted
// storage together. Only the upstream Dokploy membership RPCs are substituted.
const origin = "https://dashboard.test";
const machine: Machine = {
  platform: "linux", arch: "arm64", cpus: 8, ramBytes: 8192, freeRamBytes: 4096,
  diskBytes: 65536, freeDiskBytes: 8192, ip: "192.168.12.34", docker: true, models: ["local"], slots: 1,
};
const ai = { kind: "ai", model: "local", prompt: "Private test question" };
const app = { kind: "app", image: "nginx:alpine", port: 80 };
const invite = { action: "invite" };
const enrollment = { action: "join", name: "Laptop", machine };
const heartbeat = { action: "poll", machine, reports: [] };
const hour = 3_600_000;
const projects = ["a", "b"].map(projectId => ({
  projectId, name: "Project " + projectId, environments: [{ projectId, environmentId: "env-" + projectId }],
}));
let directory: string;
let now: number;
let tree: typeof projects;
let principal: { role: string; organizationId: string; userId: string };

beforeEach(async () => {
  now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  directory = await mkdtemp(join(tmpdir(), "switchyard-devices-"));
  vi.stubEnv("SWITCHYARD_AGENT_KEY_FILE", join(directory, "key"));
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-only-devices");
  vi.stubEnv("DOKPLOY_URL", "https://upstream.test");
  vi.stubEnv("SWITCHYARD_ASSUME_HTTPS", "false");
  tree = projects;
  principal = { role: "admin", organizationId: "org", userId: "alice" };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get("cookie")).toBe("session=admin");
    if (url.endsWith("project.all")) return Response.json(tree);
    if (url.endsWith("user.get")) return Response.json(principal);
    throw new Error("Unexpected network call.");
  }));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

const session = () => "switchyard_session=" + sealSession({ email: "display@test.invalid", dokployCookie: "session=admin" });
function send(path: "devices" | "devices/worker" | "team", data?: unknown, token?: string, headers = {}, base = origin) {
  const handler = path === "devices/worker" ? worker : path === "team" ? data ? teamPost : teamGet : data ? POST : GET;
  return handler(new Request(base + "/api/" + path, {
    method: data ? "POST" : "GET",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: "Bearer " + token } : { cookie: session(), origin: base }),
      ...headers,
    },
    body: JSON.stringify(data),
  }));
}

async function read(response: Promise<Response>, status = 200) {
  const res = await response;
  expect(res.status).toBe(status);
  expect(res.headers.get("cache-control")).toContain("no-store");
  return res.json();
}

const admin = (data?: unknown, status?: number) => read(send("devices", data), status);
const snapshot = (): Promise<DeviceSnapshot> => admin();
const work = (token: string, data: unknown, status?: number) => read(send("devices/worker", data, token), status);
const team = (token: string, data?: unknown, status?: number) => read(send("devices", data, token), status);
const grant = async (role: string): Promise<string> => (await read(send("team", {
  ...invite, name: "Member", role, projectId: "a", ttlHours: 1,
}))).token;
const run = (task: unknown, deviceId?: string, projectId = "a") => ({ action: "run", task, deviceId, projectId });
const approve = (deviceId: string, roles: Role[], projectIds = ["a"], ttlHours?: number) =>
  ({ action: "approve", deviceId, roles, projectIds, ttlHours });
const fence = ({ jobId, leaseId }: Lease) => ({ jobId, leaseId });
const done = (lease: Lease, result: string): Report => ({ ...fence(lease), status: "done", result });
const ready = (lease: Lease, port = 41000, lan = false): Report => ({ ...fence(lease), status: "ready", port, lan });

type Pair = { token: string; deviceId: string; fingerprint: string; machine: Machine };
async function pair(roles?: Role[], options: { projectIds?: string[]; ttlHours?: number; machine?: Partial<Machine> } = {}): Promise<Pair> {
  const { code } = await admin(invite);
  const info = { ...machine, ...options.machine };
  const device = await work(code, { ...enrollment, machine: info });
  if (roles) await admin(approve(device.deviceId, roles, options.projectIds, options.ttlHours));
  return { ...device, machine: info };
}

function poll(device: Pair, reports: Report[] = [], changes?: Partial<Machine>): Promise<PollResponse> {
  return work(device.token, { action: "poll", machine: { ...device.machine, ...changes }, reports });
}

describe("device authority", () => {
  it("requires HTTPS or loopback for management writes, team requests and detached workers", async () => {
    const insecure = "http://dashboard.test";
    const local = "http://127.0.0.1:3001";
    await read(send("devices", invite, undefined, {}, insecure), 403);
    const { code } = await read(send("devices", invite, undefined, {}, local));
    await read(send("devices/worker", enrollment, code, {}, insecure), 403);
    const { token } = await read(send("devices/worker", enrollment, code, {}, local));
    await read(send("devices/worker", heartbeat, token, {}, insecure), 403);
    const operator = await grant("operator");
    await read(send("devices", undefined, operator, {}, insecure), 403);
    await read(send("devices", run(ai), operator, {}, insecure), 403);
  });

  it("requires a verified admin, matching origin and an unambiguous project tree", async () => {
    await read(send("devices", invite, undefined, { origin: "https://other.test" }), 403);
    await read(send("devices", invite, undefined, { cookie: "switchyard_session=invalid" }), 401);
    expect(fetch).not.toHaveBeenCalled();
    for (const change of [{ role: "member" }, { userId: "" }, { organizationId: "" }]) {
      const previous = principal;
      principal = { ...principal, ...change };
      await admin(invite, 403);
      principal = previous;
    }
    principal.role = "owner";
    for (const malformed of [
      [projects[0], projects[0]], [{ ...projects[0], projectId: "../a" }],
      [projects[0], { ...projects[1], environments: projects[0].environments }],
      [{ ...projects[0], environments: [{ projectId: "a", environmentId: "" }] }],
    ]) {
      tree = malformed;
      await admin(invite, 403);
    }
    tree = projects;
    const device = await pair(["pool"]);
    expect((await snapshot()).audit).toContainEqual(expect.objectContaining({ actor: "admin:alice" }));
    principal.organizationId = "other";
    expect(await snapshot()).toMatchObject({ devices: [], jobs: [], audit: [] });
    await admin({ action: "revoke", deviceId: device.deviceId }, 403);
    expect((await poll(device)).status).toBe("online");
  });

  it("binds each invite to its own pending device even when identical machines join in reverse order", async () => {
    const first = await admin(invite);
    const second = await admin(invite);
    expect(first.deviceId).not.toBe(second.deviceId);
    const before = await snapshot();
    expect(before.devices).toEqual([]);
    expect(JSON.stringify(before)).not.toContain(first.deviceId);
    await admin(approve(second.deviceId, ["pool"]), 403);
    await work(second.deviceId, enrollment, 401);
    await work(first.code, { ...enrollment, deviceId: second.deviceId }, 400);

    const fromSecond = await work(second.code, enrollment);
    const fromFirst = await work(first.code, enrollment);
    expect(fromSecond.deviceId).toBe(second.deviceId);
    expect(fromFirst.deviceId).toBe(first.deviceId);
    await admin(approve(second.deviceId, ["pool"]));
    expect((await snapshot()).devices).toMatchObject([
      { id: first.deviceId, fingerprint: fromFirst.fingerprint, status: "pending", roles: [], projectIds: [] },
      { id: second.deviceId, fingerprint: fromSecond.fingerprint, status: "online", roles: ["pool"], projectIds: ["a"] },
    ]);
  });

  it("still redeems an unexpired code issued before device ID reservation exactly once", async () => {
    const { code } = await admin(invite);
    await transaction({ organizationId: "org" }, state => { delete state.invitations[0].deviceId; });
    const { deviceId } = await work(code, enrollment);
    expect((await snapshot()).devices).toMatchObject([{ id: deviceId, status: "pending" }]);
    await admin(approve(deviceId, ["pool"]));
    await work(code, enrollment, 401);
  });

  it("redeems a code only once under concurrency and never grants dashboard access to compute", async () => {
    const { code } = await admin(invite);
    const replies = await Promise.all([send("devices/worker", enrollment, code), send("devices/worker", enrollment, code)]);
    expect(replies.map(r => r.status).sort()).toEqual([200, 401]);
    const { token, deviceId, fingerprint } = await replies.find(r => r.ok)!.json();
    expect(await work(token, heartbeat)).toMatchObject({ status: "pending", fingerprint, leases: [] });
    await admin(run(ai), 409);
    await admin({ ...approve(deviceId, ["pool"]), action: "configure" }, 409);
    await admin(approve(deviceId, ["pool"], ["unseen"]), 403);
    await admin(approve(deviceId, ["pool"]));
    await admin(approve(deviceId, ["host"]), 409);
    await work(token, invite, 400);
    await work(token, enrollment, 401);
    await work(code, heartbeat, 401);
    await work(token.slice(0, -1) + (token.endsWith("x") ? "y" : "x"), heartbeat, 401);
    await team(token, invite, 403);
    await team(token, undefined, 403);
    await read(send("team", invite, token), 403);
    const view = await snapshot();
    expect(view.devices).toMatchObject([{ id: deviceId, fingerprint, roles: ["pool"], status: "online" }]);
    expect(JSON.stringify(view)).not.toMatch(/sy_device_|sy_pair_|tokenHash|display@test/);
    const files = await readdir(join(directory, "devices"));
    expect(files).toHaveLength(1);
    const file = join(directory, "devices", files[0]);
    expect(await readFile(file, "utf8")).not.toContain("Laptop");
    await writeFile(file, '"invalid"');
    await admin(invite, 503);
    expect(await readFile(file, "utf8")).toBe('"invalid"');
  });

  it("expires invitations, pending requests and temporary grants at the exact deadline", async () => {
    const { code, expiresAt } = await admin(invite);
    const pending = await pair();
    now = expiresAt;
    await work(code, enrollment, 401);
    await work(pending.token, heartbeat, 403);
    await admin(approve(pending.deviceId, ["host"]), 409);
    const device = await pair(["pool"], { ttlHours: 1 });
    const expiry = now + hour;
    const configure = { ...approve(device.deviceId, ["host"]), action: "configure", keepExpiry: true };
    now += 15_000;
    await admin({ ...configure, ttlHours: 1 }, 400);
    await admin({ ...configure, action: "approve" }, 400);
    await admin(configure);
    expect((await snapshot()).devices[0]).toMatchObject({ expiresAt: expiry, roles: ["host"] });
    now = expiry - DRAIN_MS;
    expect((await poll(device)).status).toBe("draining");
    await admin(run(app, device.deviceId), 409);
    now = expiry;
    await work(device.token, heartbeat, 403);
    await admin(configure, 409);
    expect((await snapshot()).devices.map(d => d.status)).toEqual(["expired", "expired"]);
  });

  it("supports explicit renewal and conversion to permanent membership", async () => {
    const { deviceId } = await pair(["pool"], { ttlHours: 1 });
    const configure = { ...approve(deviceId, ["pool"]), action: "configure" };
    now += 10_000;
    await admin({ ...configure, ttlHours: 8 });
    expect((await snapshot()).devices[0].expiresAt).toBe(now + 8 * hour);
    await admin(configure);
    await admin({ ...configure, keepExpiry: true });
    expect((await snapshot()).devices[0]).not.toHaveProperty("expiresAt");
  });

  it("can revoke compute when the separate team ledger is busy", async () => {
    const device = await pair(["pool"]);
    const teamDir = join(directory, "team");
    const [entry] = await readdir(teamDir);
    await writeFile(join(teamDir, entry + ".lock"), "busy", { flag: "wx" });
    await admin(invite, 503);
    await admin({ action: "revoke", deviceId: device.deviceId });
    await work(device.token, heartbeat, 403);
  });

  it("rejects mixed authority, unsafe payloads and credential echoes without reflecting them", async () => {
    const device = await pair(["host", "pool"]);
    for (const header of ["origin", "cookie", "next-action", "referer", "sec-fetch-site"]) {
      await read(send("devices/worker", heartbeat, device.token, { [header]: "other" }), 401);
    }
    for (const task of [
      { ...app, command: "other" }, { ...app, image: "localhost/image" }, { ...app, image: "registry.test/a" },
      { ...app, image: "--privileged" }, { ...app, port: 65536 }, { ...ai, prompt: device.token },
      { ...ai, prompt: "x".repeat(128 * 1024) }, { ...ai, prompt: "\u200b" },
    ]) {
      expect(JSON.stringify(await admin(run(task), 400))).not.toContain(device.token);
    }
    for (const bad of [{ ip: "host.test" }, { slots: 17 }, { models: [device.token] }, { freeRamBytes: 99999 }]) {
      await work(device.token, { ...heartbeat, machine: { ...machine, ...bad } }, 400);
    }
    expect((await snapshot()).jobs).toEqual([]);
  });

  it("blocks MCP credentials in enrollment, device telemetry, prompts, models and replies", async () => {
    const secret = "sy_mcp_" + "x-2_".repeat(11);
    const { code } = await admin(invite);
    await work(code, { ...enrollment, name: "Laptop " + secret }, 400);
    const device = await pair(["pool"]);
    await work(device.token, { ...heartbeat, machine: { ...machine, models: [secret] } }, 400);
    await admin(run({ ...ai, prompt: secret }), 400);
    await expect(runDeviceModel("org", "a", "local", secret)).rejects.toThrow("could not complete");
    await expect(runDeviceModel("org", "a", secret, "hello")).rejects.toThrow("could not complete");
    await admin(run(ai));
    const [lease] = (await poll(device)).leases;
    const error = await work(device.token, { ...heartbeat, reports: [done(lease, secret)] }, 400);
    expect(JSON.stringify([error, await snapshot()])).not.toContain(secret);
  });
});

describe("project retirement", () => {
  it("repeats the device fence after an interruption between the two ledger writes", async () => {
    const device = await pair(["host", "pool"]);
    const operator = await grant("operator");
    await admin(run(app));
    const [lease] = (await poll(device)).leases;
    await poll(device, [ready(lease)]);
    const devices = join(directory, "devices");
    const lock = join(devices, (await readdir(devices))[0] + ".lock");
    await writeFile(lock, "busy", { flag: "wx" });
    await expect(retireTeamProject("org", "a")).rejects.toThrow();
    const teamDir = join(directory, "team");
    const marker = join(teamDir, (await readdir(teamDir)).find(name => name.startsWith("retire-"))!);
    await rm(lock);
    await rename(marker, marker + ".recover");
    const view = await snapshot();
    expect(view.projects.map(project => project.projectId)).toContain("a");
    expect(view.devices[0].projectIds).toEqual([]);
    expect(view.jobs).toEqual([]);
    expect((await poll(device, [ready(lease)])).leases).toEqual([]);
    await team(operator, undefined, 403);
  });

  it("retires active and queued work without interrupting other projects", async () => {
    const device = await pair(["host", "pool"], { projectIds: ["a", "b"], machine: { slots: 2 } });
    await admin(run(app));
    await admin(run(ai, undefined, "b"));
    const { job: queued } = await admin(run(ai));
    const [serving, other] = (await poll(device)).leases;
    await poll(device, [ready(serving)]);
    await retireProject("org", "a");
    expect(await deviceModels("org", "a")).toEqual([]);
    expect((await poll(device, [ready(serving)])).leases).toEqual([other]);
    // A configuration already authorized against an older project tree must
    // also pass the device ledger's current inventory under lock.
    await expect(manage({ role: "admin", actor: "admin:alice", organizationId: "org", projects }, {
      action: "configure", roles: ["pool"], projectIds: ["a"], deviceId: device.deviceId,
    })).rejects.toMatchObject({ status: 403 });
    now++;
    tree = [projects[1]];
    const view = await snapshot();
    expect(view.devices[0].projectIds).toEqual(["b"]);
    expect(view.jobs).toMatchObject([{ id: other.jobId }]);
    expect(view.audit.filter(e => e.action === "cancelled").map(e => e.target).sort())
      .toEqual([serving.jobId, queued.id].sort());
  });

  it("reconciles an authoritative tree across devices and team grants and does not restore old permissions", async () => {
    const viewer = await grant("viewer");
    const device = await pair(["pool"]);
    await admin(run(ai));
    const [lease] = (await poll(device)).leases;
    for (const malformed of [["a", "a"], ["bad/id"]]) {
      await expect(reconcileProjects("org", malformed, now)).rejects.toMatchObject({ status: 403 });
    }
    expect((await poll(device)).leases).toEqual([lease]);
    now++;
    tree = [];
    expect((await snapshot()).devices[0].projectIds).toEqual([]);
    expect((await poll(device, [done(lease, "retired")])).leases).toEqual([]);
    await team(viewer, undefined, 403);
    now++;
    tree = projects;
    expect((await snapshot()).jobs).toEqual([]);
    await team(viewer, undefined, 403);
    await admin(run(ai), 403);
  });

  it("keeps an explicit retirement in force until a failed deletion is verified and grants are replaced", async () => {
    const device = await pair(["pool"]);
    await admin(run(ai));
    await retireProject("org", "a");
    now++;
    const configure = { action: "configure", deviceId: device.deviceId, roles: ["pool"], projectIds: ["a"] } as const;
    expect((await snapshot()).projects.map(p => p.projectId)).toEqual(["b"]);
    await admin(configure, 403);
    await restoreProject("org", "a");
    expect(await deviceModels("org", "a")).toEqual([]);
    now++;
    const view = await snapshot();
    expect(view.projects.map(p => p.projectId)).toEqual(["a", "b"]);
    expect(view.devices[0].projectIds).toEqual([]);
    expect(view.jobs).toEqual([]);
    await admin(run(ai), 409);
    await admin(configure);
    await admin(run(ai));
  });

  it("refuses delayed project reads before they can discard a newer grant or job", async () => {
    const device = await pair(["pool"]);
    const earlier = now;
    let release!: (value: Response) => void;
    const delayed = new Promise<Response>(resolve => { release = resolve; });
    let started!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    vi.mocked(fetch).mockImplementationOnce(() => {
      started();
      return delayed;
    });
    const slow = send("devices");
    await waiting;
    now++;
    await admin(run(ai));
    release(Response.json([projects[1]]));
    expect((await slow).ok).toBe(false);
    for (const bad of [earlier, now + 1, NaN]) {
      await expect(reconcileProjects("org", ["b"], bad)).rejects.toMatchObject({ status: 403 });
    }
    expect((await poll(device)).leases).toHaveLength(1);
    expect((await snapshot()).devices[0].projectIds).toEqual(["a"]);
  });

  it("bounds detached leases to 24 hours from verification while keeping health active", async () => {
    const device = await pair(["pool", "host"]);
    const { token } = await read(send("team", { ...invite, name: "Operator", role: "operator", projectId: "a", ttlHours: 48 }));
    const cutoff = now + 24 * hour;
    now = cutoff - 5000;
    await poll(device);
    await team(token, run(app));
    await team(token, run(ai));
    const [lease] = (await poll(device)).leases;
    expect(lease).toMatchObject({ expiresAt: cutoff, ttlMs: 5000 });
    await poll(device, [ready(lease)]);
    now = cutoff;
    expect(await poll(device, [ready(lease)])).toMatchObject({ status: "online", leases: [] });
    expect(await deviceModels("org", "a")).toEqual([]);
    await team(token, undefined, 403);
    const refreshed = await snapshot();
    expect(refreshed.jobs.map(job => job.status)).toEqual(["cancelled", "cancelled"]);
    expect(refreshed.jobs[1]).not.toHaveProperty("url");
    await team(token, run(ai));
    expect((await poll(device)).leases).toMatchObject([{ task: ai }]);
  });

  it("cannot revive old work when the admin refresh is the first request after a lapse", async () => {
    const device = await pair(["pool", "host"]);
    await admin(run(app));
    const [lease] = (await poll(device)).leases;
    await poll(device, [ready(lease)]);
    now += 24 * hour;
    expect((await snapshot()).jobs[0].status).toBe("cancelled");
    expect((await poll(device, [ready(lease)])).leases).toEqual([]);
    await admin(run(app));
    expect((await poll(device)).leases[0].leaseId).not.toBe(lease.leaseId);
  });
});

describe("routing and lease ownership", () => {
  it("invalidates old preview links and leases before accepting a restarted worker's first poll", async () => {
    const device = await pair(["host"]);
    await admin(run(app, device.deviceId));
    const [original] = (await poll(device)).leases;
    await poll(device, [ready(original)]);
    const { code } = await admin(invite);
    await work(code, { action: "resume" }, 401);
    expect(await work(device.token, { action: "resume" })).toEqual({ ok: true });
    const view = await snapshot();
    expect(view.devices[0].status).toBe("offline");
    expect(view.jobs[0]).not.toHaveProperty("url");
    const [fresh] = (await poll(device, [ready(original)])).leases;
    expect(fresh.jobId).toBe(original.jobId);
    expect(fresh.leaseId).not.toBe(original.leaseId);
    await poll(device, [ready(fresh, 45000)]);
    expect((await snapshot()).jobs[0].url).toBe("http://127.0.0.1:45000");
  });

  it("enforces role, capability and project on every placement and fences withdrawn grants", async () => {
    const host = await pair(["host"]);
    const direct = await pair(["delegate", "failover"]);
    const idle = await pair([]);
    const other = await pair(["host", "delegate", "pool"], { projectIds: ["b"] });
    await admin(run(ai, host.deviceId), 403);
    await admin(run(app, direct.deviceId), 403);
    await admin(run(ai, idle.deviceId), 403);
    await admin(run(ai, other.deviceId), 403);
    await admin(run(app), 409);
    await admin(run(ai), 409);
    await admin(run({ ...ai, model: "other" }, direct.deviceId), 409);
    await admin(run(ai, direct.deviceId));
    const [initial] = (await poll(direct)).leases;
    expect(initial.task).toEqual(ai);
    await admin({ ...approve(direct.deviceId, ["failover"]), action: "configure" });
    expect((await poll(direct, [done(initial, "stale")])).leases).toEqual([]);
    expect((await snapshot()).jobs[0].status).toBe("queued");
    now += AI_MS;
    expect((await snapshot()).jobs[0].status).toBe("failed");
  });

  it("keeps results private, rejects another worker's report and prevents duplicate completions", async () => {
    const device = await pair(["pool"]);
    const idle = await pair([]);
    await admin(run(ai));
    const [lease] = (await poll(device)).leases;
    expect(lease).toMatchObject({ ttlMs: HEARTBEAT_MS, task: ai });
    const report = done(lease, "private output");
    await poll(idle, [report]);
    await poll(device, [ready(lease)]);
    expect((await snapshot()).jobs[0].status).toBe("running");
    await poll(device, [report, done(lease, "duplicate")]);
    const view = await snapshot();
    expect(view.jobs[0]).toMatchObject({ status: "done", result: "private output" });
    expect(JSON.stringify(view)).not.toContain(ai.prompt);
    expect(JSON.stringify(view)).not.toContain(lease.leaseId);
    expect(view.audit.filter(e => e.action === "done")).toHaveLength(1);
    principal.userId = "bob";
    expect((await snapshot()).jobs[0]).not.toHaveProperty("result");
  });

  it("reclaims stale capacity before a late heartbeat and fences the original worker on reconnect", async () => {
    const primary = await pair(["delegate"]);
    const backup = await pair(["failover"], { machine: { slots: 2 } });
    await admin(run(ai, primary.deviceId));
    const [first] = (await poll(primary)).leases;
    const { job } = await admin(run(ai, primary.deviceId));
    expect(job.status).toBe("queued");
    now += HEARTBEAT_MS - 1;
    expect((await poll(backup)).leases).toEqual([]);
    now++;
    expect((await poll(primary, [done(first, "too late")])).leases).toEqual([]);
    const replacements = (await poll(backup)).leases;
    expect(replacements.map(l => l.jobId)).toEqual([first.jobId, job.id]);
    expect(replacements[0].leaseId).not.toBe(first.leaseId);
    await admin({ action: "cancel", jobId: job.id });
    await poll(backup, replacements.map(l => done(l, "ok")));
    expect((await snapshot()).jobs).toMatchObject([{ status: "cancelled" }, { status: "done", result: "ok" }]);
  });

  it("fences an expired lease even when the same worker receives another attempt", async () => {
    const device = await pair(["pool"]);
    await admin(run(ai));
    const [first] = (await poll(device)).leases;
    now += HEARTBEAT_MS;
    const [retry] = (await poll(device, [done(first, "late")])).leases;
    expect(retry.jobId).toBe(first.jobId);
    expect(retry.leaseId).not.toBe(first.leaseId);
    await poll(device, [done(first, "stale"), done(retry, "fresh")]);
    expect((await snapshot()).jobs[0].result).toBe("fresh");
  });

  it("balances concurrent jobs, queues excess demand and releases slots on completion", async () => {
    const one = await pair(["pool"]);
    const two = await pair(["pool"]);
    await Promise.all([admin(run(ai)), admin(run(ai)), admin(run(ai))]);
    const [first] = (await poll(one)).leases;
    const [second] = (await poll(two)).leases;
    const queued = (await snapshot()).jobs.find(job => job.status === "queued");
    expect(first.jobId).not.toBe(second.jobId);
    expect(queued).toBeDefined();
    const [next] = (await poll(one, [done(first, "finished")])).leases;
    expect(next.jobId).toBe(queued?.id);
    expect((await poll(two)).leases).toEqual([second]);
  });

  it("retries on a compatible peer, then fails without cycling through failed devices", async () => {
    const primary = await pair(["host"]);
    const standby = await pair(["host", "failover"]);
    const wrongProject = await pair(["host", "failover"], { projectIds: ["b"] });
    await admin(run(app, primary.deviceId));
    for (const device of [primary, standby]) {
      const [lease] = (await poll(device)).leases;
      await poll(device, [{ ...fence(lease), status: "failed" }]);
    }
    expect((await poll(wrongProject)).leases).toEqual([]);
    expect((await snapshot()).jobs[0].status).toBe("failed");
  });

  it("keeps healthy previews serving until handoff, then revokes the retired lease", async () => {
    const primary = await pair(["host"], { ttlHours: 1 });
    const standby = await pair(["host", "failover"]);
    now += hour - DRAIN_MS - 5000;
    await poll(primary);
    await poll(standby);
    await admin(run(app, primary.deviceId));
    const [lease] = (await poll(primary)).leases;
    await poll(primary, [ready(lease)]);
    now += 5000;
    expect(await poll(primary)).toMatchObject({ status: "draining", leases: [{ leaseId: lease.leaseId }] });
    const [next] = (await poll(standby)).leases;
    expect(next.jobId).toBe(lease.jobId);
    expect((await snapshot()).jobs[0]).toMatchObject({ deviceId: primary.deviceId, url: "http://127.0.0.1:41000" });
    await poll(standby, [ready(next, 42000)]);
    expect((await poll(primary, [ready(lease)])).leases).toEqual([]);
    expect((await snapshot()).jobs[0]).toMatchObject({ deviceId: standby.deviceId, url: "http://127.0.0.1:42000" });
  });

  it("withdraws a failed retiring link without invalidating its replacement", async () => {
    const primary = await pair(["host"]);
    const standby = await pair(["host", "failover"]);
    await admin(run(app, primary.deviceId));
    const [lease] = (await poll(primary)).leases;
    await poll(primary, [ready(lease)]);
    await admin({ action: "drain", deviceId: primary.deviceId });
    const [next] = (await poll(standby)).leases;
    await poll(primary, [{ ...fence(lease), status: "failed" }]);
    expect((await snapshot()).jobs[0]).not.toHaveProperty("url");
    await poll(standby, [ready(next, 42000)]);
    expect((await snapshot()).jobs[0].url).toBe("http://127.0.0.1:42000");
  });

  it("keeps the serving app when a drain is cancelled during replacement startup", async () => {
    const primary = await pair(["host"]);
    const standby = await pair(["host", "failover"]);
    await admin(run(app, primary.deviceId));
    const [original] = (await poll(primary)).leases;
    await poll(primary, [ready(original)]);
    await admin({ action: "drain", deviceId: primary.deviceId });
    const [next] = (await poll(standby)).leases;
    await admin({ ...approve(primary.deviceId, ["host"]), action: "configure", keepExpiry: true });
    expect((await poll(standby, [ready(next, 42000)])).leases).toEqual([]);
    expect((await poll(primary)).leases).toEqual([original]);
    expect((await snapshot()).jobs[0].url).toBe("http://127.0.0.1:41000");
  });

  it("moves work immediately on leave and rejects revoked credentials and new targeting", async () => {
    const primary = await pair(["host"]);
    const standby = await pair(["host", "failover"]);
    await admin(run(app, primary.deviceId));
    const [lease] = (await poll(primary)).leases;
    await work(primary.token, { action: "leave" });
    const [next] = (await poll(standby)).leases;
    expect(next.jobId).toBe(lease.jobId);
    expect((await poll(primary, [ready(lease)])).leases).toEqual([]);
    await admin({ action: "revoke", deviceId: standby.deviceId });
    await work(standby.token, { ...heartbeat, reports: [ready(next)] }, 403);
    await admin(run(app, standby.deviceId), 403);
    const [resumed] = (await poll(primary)).leases;
    expect(resumed.jobId).toBe(lease.jobId);
    expect(resumed.leaseId).not.toBe(lease.leaseId);
  });
});

describe("preview destinations", () => {
  it("pins the pending address and never approves a different LAN address through a role edit", async () => {
    const device = await pair();
    const moved = { ...device, machine: { ...machine, ip: "10.0.0.5" } };
    await work(device.token, { ...heartbeat, machine: moved.machine }, 400);
    expect((await snapshot()).devices[0].machine.ip).toBe(machine.ip);
    await admin(approve(device.deviceId, ["host"]));
    await poll(moved);
    await admin({ ...approve(device.deviceId, ["host", "pool"]), action: "configure", keepExpiry: true });
    await admin(run(app));
    const [lease] = (await poll(moved)).leases;
    await poll(moved, [ready(lease, 43000, true)]);
    const job = (await snapshot()).jobs[0];
    expect(job).not.toHaveProperty("url");
    expect(job.status).toBe("failed");
  });

  it("publishes only the approved private IP, drops stale links and rejects worker-supplied URLs", async () => {
    const host = await pair(["host"]);
    await admin(run(app, host.deviceId));
    const [lease] = (await poll(host)).leases;
    const report = ready(lease, 43000, true);
    for (const override of [{ url: "http://host.test" }, { port: 80 }, { port: 65536 }]) {
      await work(host.token, { ...heartbeat, reports: [{ ...report, ...override }] }, 400);
    }
    await poll(host, [report]);
    expect((await snapshot()).jobs[0].url).toBe("http://192.168.12.34:43000");
    const changed = { ip: "192.168.12.35" };
    const [next] = (await poll(host, [], changed)).leases;
    expect(next.leaseId).not.toBe(lease.leaseId);
    expect((await snapshot()).jobs[0]).not.toHaveProperty("url");
    await poll(host, [ready(next, 43000, true)], changed);
    expect((await snapshot()).jobs[0].status).toBe("failed");
  });

  it("never retargets an existing link to a different port", async () => {
    const host = await pair(["host"]);
    await admin(run(app, host.deviceId));
    const [lease] = (await poll(host)).leases;
    await poll(host, [ready(lease)]);
    await poll(host, [ready(lease, 42000)]);
    expect((await snapshot()).jobs[0]).not.toHaveProperty("url");
  });

  it.each(["203.0.113.8", "169.254.169.254", "127.0.0.1", "::1", "100.128.0.1", "172.32.0.1"])(
    "rejects an unapproved LAN address range even when present at pairing (%s)", async ip => {
      const host = await pair(["host"], { machine: { ip } });
      await admin(run(app, host.deviceId));
      const [lease] = (await poll(host)).leases;
      await poll(host, [ready(lease, 45000, true)]);
      const job = (await snapshot()).jobs[0];
      expect(job).not.toHaveProperty("url");
      expect(job.status).toBe("failed");
    });
});

describe("project-scoped identities", () => {
  it("checks expiry again after waiting for the device lock", async () => {
    await pair(["pool"]);
    const dir = join(directory, "devices");
    const [entry] = await readdir(dir);
    let pending!: ReturnType<typeof manage>;
    await exclusive(join(dir, entry), async () => {
      pending = manage({ role: "operator", actor: "team:member", organizationId: "org",
        projectId: "a", expiresAt: now + 1 }, { action: "run", task: { ...ai, kind: "ai" }, projectId: "a" });
      now++;
    });
    await expect(pending).rejects.toMatchObject({ status: 403 });
    expect((await snapshot()).jobs).toEqual([]);
  });

  it("limits concurrent jobs per actor and project, releasing quota on cancellation", async () => {
    const operator = await grant("operator");
    await pair(["pool"], { projectIds: ["a", "b"] });
    const jobs = await Promise.all(Array.from({ length: 8 }, () => team(operator, run(ai))));
    await team(operator, run(ai), 429);
    await Promise.all(Array.from({ length: 8 }, () => admin(run(ai))));
    principal.userId = "charlie";
    await admin(run(ai), 429);
    await admin(run(ai, undefined, "b"));
    await team(operator, { action: "cancel", jobId: jobs[0].job.id });
    await team(operator, run(ai));
  });

  it("counts queued and serving previews against separate actor and project limits", async () => {
    const operator = await grant("operator");
    const device = await pair(["host", "pool"]);
    await team(operator, run(app));
    const [lease] = (await poll(device)).leases;
    await poll(device, [ready(lease)]);
    await team(operator, run(app));
    await team(operator, run(app), 429);
    await admin(run(app));
    await admin(run(app));
    principal.userId = "charlie";
    await admin(run(app), 429);
    await admin(run(ai));
    await team(operator, { action: "cancel", jobId: lease.jobId });
    await admin(run(app));
  });

  it("limits viewers to project jobs and operators to pool actions, including cancellation", async () => {
    const viewer = await grant("viewer");
    const operator = await grant("operator");
    const device = await pair(["delegate", "pool"], { projectIds: ["a", "b"], machine: { slots: 4 } });
    const { job: hidden } = await admin(run(ai, undefined, "b"));
    const { job: targeted } = await admin(run(ai, device.deviceId));
    await team(viewer, run(ai), 403);
    await team(operator, run(ai, device.deviceId), 403);
    await team(operator, run(ai, undefined, "b"), 403);
    await team(operator, invite, 403);
    await team(operator, { action: "revoke", deviceId: device.deviceId }, 403);
    await team(operator, { action: "cancel", jobId: hidden.id }, 403);
    await team(operator, { action: "cancel", jobId: targeted.id }, 403);
    const { job } = await team(operator, run(ai));
    expect(job).not.toHaveProperty("deviceId");
    expect(await team(viewer)).toEqual({
      role: "viewer", projectId: "a", jobs: [job, {
        id: targeted.id, projectId: "a", kind: "ai", label: "local", status: "running", createdAt: now,
      }],
    });
    await team(viewer, { action: "cancel", jobId: job.id }, 403);
    await team(operator, { action: "cancel", jobId: job.id });
    expect((await poll(device)).leases.map(l => l.jobId)).toEqual([hidden.id, targeted.id]);
    const { audit } = await read(send("team"));
    expect(audit).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "allowed cancel" }),
      expect.objectContaining({ action: "refused run" }),
    ]));
    expect(JSON.stringify(audit)).not.toContain(operator);
  });

  it("separates actors' results and denies mixed, expired and revoked grants", async () => {
    const viewer = await grant("viewer");
    const operator = await grant("operator");
    const device = await pair(["pool"]);
    await work(operator, heartbeat, 401);
    for (const header of ["origin", "next-action", "cookie"]) {
      await read(send("devices", run(ai), operator, { [header]: session() }), 403);
    }
    await team(operator, run(ai));
    const [lease] = (await poll(device)).leases;
    await poll(device, [done(lease, "team result")]);
    expect((await team(operator)).jobs[0].result).toBe("team result");
    expect((await team(viewer)).jobs[0]).not.toHaveProperty("result");
    expect((await snapshot()).jobs[0]).not.toHaveProperty("result");
    const { members } = await read(send("team"));
    const { id } = members.find((m: { role: string }) => m.role === "operator");
    await read(send("team", { action: "revoke", id }));
    await team(operator, undefined, 403);
    await team(operator, run(ai), 403);
    now += hour;
    await team(viewer, undefined, 403);
  });

  it("keeps retries within the project's pool", async () => {
    const operator = await grant("operator");
    const pooled = await pair(["pool"]);
    const standby = await pair(["failover"]);
    await team(operator, run(ai));
    const [lease] = (await poll(pooled)).leases;
    await work(pooled.token, { action: "leave" });
    expect((await poll(standby)).leases).toEqual([]);
    const replacement = await pair(["pool"]);
    const [next] = (await poll(replacement)).leases;
    expect(next.jobId).toBe(lease.jobId);
    expect(next.leaseId).not.toBe(lease.leaseId);
  });
});

async function waitForLease(device: Pair): Promise<Lease> {
  return vi.waitFor(async () => {
    const { leases } = await poll(device);
    expect(leases).toHaveLength(1);
    return leases[0];
  }, { interval: 15, timeout: 2000 });
}

describe("workbench inference", () => {
  it.each([true, false])("keeps probes internal and negotiates worker support (%s)", async (supported) => {
    const pool = await pair(["pool"]);
    await admin(run({ ...ai, probe: true }), 400);
    const headers = supported ? { "X-Switchyard-AI-Probe": "1" } : {};
    const next = (reports: Report[] = []) => read(send("devices/worker", { ...heartbeat, reports }, pool.token, headers));
    const result = runDeviceModel("org", "a", ai.model, ai.prompt, undefined, "probe");
    const lease = await vi.waitFor(async () => {
      const { leases } = await next();
      expect(leases).toHaveLength(1);
      return leases[0];
    });
    expect(lease.task).toEqual(supported ? { ...ai, probe: true } : ai);
    const changed = supported ? {} : { "X-Switchyard-AI-Probe": "1" };
    const renewed = await read(send("devices/worker", heartbeat, pool.token, changed));
    expect(renewed.leases[0].task).toEqual(lease.task);
    expect((await snapshot()).jobs).toEqual([]);
    await next([done(lease, "untrusted text")]);
    expect(await result).toBe("OK");
    await admin(run(ai));
    expect((await next()).leases[0].task).toEqual(ai);
  });

  it("offers only online project models and hides the prompt, job and answer from the dashboard", async () => {
    const pool = await pair(["pool"]);
    await pair(["delegate"], { machine: { models: ["direct"] } });
    await pair(["pool"], { projectIds: ["b"], machine: { models: ["other"] } });
    expect(await deviceModels("org", "a")).toEqual(["local"]);
    expect(await deviceModels("org", "b")).toEqual(["other"]);
    expect(await deviceModels("other", "a")).toEqual([]);
    const result = runDeviceModel("org", "a", ai.model, ai.prompt);
    const lease = await waitForLease(pool);
    expect(lease.task).toEqual(ai);
    expect((await snapshot()).jobs).toEqual([]);
    await admin({ action: "cancel", jobId: lease.jobId }, 403);
    await poll(pool, [done(lease, "workbench answer")]);
    expect(await result).toBe("workbench answer");
    expect((await snapshot()).jobs).toEqual([]);
    await work(pool.token, { action: "leave" });
    expect(await deviceModels("org", "a")).toEqual([]);
  });

  it("fences cancelled inference and never dispatches an accidentally pasted credential", async () => {
    const pool = await pair(["pool"]);
    await expect(runDeviceModel("org", "a", ai.model, pool.token)).rejects.toThrow("could not complete");
    const controller = new AbortController();
    const result = runDeviceModel("org", "a", ai.model, ai.prompt, controller.signal);
    const lease = await waitForLease(pool);
    controller.abort();
    await expect(result).rejects.toThrow("could not complete");
    expect((await poll(pool, [done(lease, "late")])).leases).toEqual([]);
    expect((await snapshot()).jobs).toEqual([]);
  });
});

describe("portable app handoff", () => {
  const portable = { machine: { portable: true as const } };
  const saved = (message: string) => gzipSync(message).toString("base64");
  const original = saved("private file and SQLite WAL");
  const updated = saved("committed changes");
  const reply = { status: 200, headers: { "content-type": "text/plain" }, body: Buffer.from("ok").toString("base64") };
  const request = (jobId: string) => ({ action: "request", jobId, path: "/save", method: "POST", body: "YWJj" });
  function sendRelay(device: Pair, lease: Lease, data: object, status = 200, headers = {}) {
    return read(relay(new Request(origin + "/api/devices/relay", {
      method: "POST", body: JSON.stringify({ ...fence(lease), ...data }),
      headers: { "content-type": "application/json", authorization: "Bearer " + device.token, ...headers },
    })), status);
  }
  const restore = { action: "restore" };
  const commit = (revision: number, archive?: string) => ({ action: "commit", revision, archive });
  async function start(device: Pair, pooled = false) {
    const { job } = await admin(run(app, pooled ? undefined : device.deviceId));
    const [lease] = (await poll(device)).leases;
    expect(lease.task).toEqual({ ...app, portable: true });
    expect(await sendRelay(device, lease, restore)).toEqual({ revision: 0 });
    expect(await sendRelay(device, lease, commit(0, original))).toEqual({ revision: 1 });
    expect(job.url).toBe("/devices/apps/" + job.id);
    return lease;
  }
  it("publishes replies after durable commit, drains to a chosen host, then recovers at the same link after a crash", async () => {
    const a = await pair(["host", "failover"], portable);
    const b = await pair(["host"], portable);
    const lease = await start(a);
    const { jobId } = lease;
    const response = admin(request(jobId));
    const { request: dispatched } = await sendRelay(a, lease, { action: "next", revision: 1 });
    expect(dispatched).toMatchObject({ path: "/save", method: "POST", body: "YWJj", headers: {} });
    await sendRelay(a, lease, commit(1), 403);
    await sendRelay(a, lease, { ...commit(1), requestId: jobId, reply }, 403);
    const save = { ...commit(1, updated), requestId: dispatched.id, reply };
    await sendRelay(a, lease, save);
    expect(await response).toEqual(reply);
    await sendRelay(a, lease, save, 403);
    await admin({ action: "move", jobId, deviceId: b.deviceId });
    expect((await poll(b)).leases).toEqual([]);
    await admin(request(jobId), 503);
    expect(await sendRelay(a, lease, { action: "next", revision: 2 })).toEqual({ drain: true });
    await sendRelay(a, lease, { ...commit(2), drain: true });
    const [moved] = (await poll(b)).leases;
    await sendRelay(a, lease, commit(3, original), 403);
    expect(await sendRelay(b, moved, restore)).toEqual({ revision: 3, archive: updated });
    expect((await snapshot()).jobs[0]).toMatchObject({ moving: true, status: "running" });
    await sendRelay(b, moved, commit(3));
    const link = "/devices/apps/" + jobId;
    expect((await snapshot()).jobs[0]).toMatchObject({ status: "ready", url: link, deviceId: b.deviceId });
    const final = saved("new writer on host B");
    await sendRelay(b, moved, commit(4, final));
    now += HEARTBEAT_MS;
    const [backup] = (await poll(a)).leases;
    await sendRelay(b, moved, commit(5, updated), 403);
    expect(await sendRelay(a, backup, restore)).toEqual({ revision: 5, archive: final });
    await sendRelay(a, backup, commit(5));
    expect((await snapshot()).jobs[0]).toMatchObject({ url: link, status: "ready", deviceId: a.deviceId });
    const files = join(directory, "device-data");
    for (const file of await readdir(files)) {
      expect(await readFile(join(files, file), "utf8")).not.toContain(final);
    }
    await admin({ action: "cancel", jobId });
    expect(await readdir(files)).toEqual([]);
    await sendRelay(a, backup, commit(6, original), 403);
  });
  it("never downgrades after a failed destination or silently restores empty data", async () => {
    const a = await pair(["host"], portable);
    const b = await pair(["host"], portable);
    const direct = await pair(["host", "failover"]);
    const lease = await start(a);
    await admin({ action: "move", jobId: lease.jobId, deviceId: direct.deviceId }, 409);
    await admin({ action: "move", jobId: lease.jobId, deviceId: b.deviceId });
    await sendRelay(a, lease, { ...commit(1, updated), drain: true });
    const [replacement] = (await poll(b)).leases;
    await sendRelay(b, replacement, restore);
    await poll(b, [{ ...fence(replacement), status: "failed" }]);
    const [fallback] = (await poll(a)).leases;
    expect(await sendRelay(a, fallback, restore)).toEqual({ revision: 2, archive: updated });
    await sendRelay(a, fallback, commit(2));
    await admin({ action: "drain", deviceId: a.deviceId });
    await sendRelay(a, fallback, { ...commit(3), drain: true });
    now += hour;
    expect((await poll(direct)).leases).toEqual([]);
    expect((await snapshot()).jobs[0]).toMatchObject({ status: "queued", moving: true });
    const files = join(directory, "device-data");
    for (const file of await readdir(files)) await writeFile(join(files, file), '"broken"');
    await admin({ action: "configure", deviceId: b.deviceId, projectIds: ["a"], roles: ["host", "failover"] });
    const [attempt] = (await poll(b)).leases;
    await sendRelay(b, attempt, restore, 503);
    await sendRelay(b, attempt, commit(4, original), 403);
  });

  it("requires the issued worker, a restore and initial snapshot, and strict scoped app inputs", async () => {
    const host = await pair(["host"], portable);
    const other = await pair(["host"], portable);
    await admin(run(app, host.deviceId));
    const [lease] = (await poll(host)).leases;
    const { jobId } = lease;
    await sendRelay(other, lease, restore, 403);
    await sendRelay(host, lease, restore, 401, { cookie: session() });
    await sendRelay(host, lease, commit(0, original), 403);
    await sendRelay(host, lease, restore);
    await sendRelay(host, lease, commit(0), 403);
    await sendRelay(host, lease, commit(0, "not a snapshot"), 400);
    await poll(host, [ready(lease)]);
    expect((await snapshot()).jobs[0].status).toBe("running");
    await sendRelay(host, lease, commit(0, original));
    const send = request(jobId);
    for (const path of ["//other", "https://other", "/a\\b", "/x\r\n", "/#"]) await admin({ ...send, path }, 400);
    await admin({ ...send, headers: { cookie: "x" } }, 400);
    await admin({ ...send, body: Buffer.from(host.token).toString("base64") }, 400);
    await team(await grant("operator"), send, 403);
    await team(await grant("viewer"), send, 403);
    await admin({ action: "revoke", deviceId: host.deviceId });
    await sendRelay(host, lease, commit(1), 403);
  });

  it("allows project operators to use the pool alone and keeps temporary access bounded", async () => {
    const a = await pair(["host", "pool"], { ...portable, ttlHours: 1 });
    const lease = await start(a, true);
    const b = await pair(["host", "pool"], portable);
    const operator = await grant("operator");
    const move = { action: "move", jobId: lease.jobId };
    await team(operator, { ...move, deviceId: b.deviceId }, 403);
    const result = team(operator, request(lease.jobId));
    const { request: dispatched } = await sendRelay(a, lease, { action: "next", revision: 1 });
    await sendRelay(a, lease, { ...commit(1), requestId: dispatched.id, reply });
    expect(await result).toEqual(reply);
    await team(operator, move);
    now += hour;
    await team(operator, request(lease.jobId), 403);
    await sendRelay(a, lease, commit(2, updated), 403);
    const [standby] = (await poll(b)).leases;
    expect((await sendRelay(b, standby, restore)).archive).toBe(original);
  });

  it("revokes a queued operator write before worker pickup", async () => {
    const device = await pair(["pool", "host"], portable);
    const lease = await start(device, true);
    const token = await grant("operator");
    const result = team(token, request(lease.jobId), 403);
    await vi.waitFor(async () => {
      const history = (await read(send("team"))).audit;
      expect(history.some((item: { action: string }) => item.action === "allowed request")).toBe(true);
    });
    const { members } = await read(send("team"));
    await read(send("team", { action: "revoke", id: members[0].id }));
    expect(await sendRelay(device, lease, { action: "next", revision: 1 })).toEqual({});
    await result;
    await sendRelay(device, lease, commit(1));
  });

  it.each([true, false])("requires explicit resume after a full verification lapse (worker first %s)", async workerFirst => {
    const device = await pair(["host", "pool"], portable);
    const lease = await start(device, true);
    now += 24 * hour;
    if (workerFirst) expect((await poll(device)).leases).toEqual([]);
    expect((await snapshot()).jobs[0]).toMatchObject({ paused: true, status: "queued" });
    expect((await poll(device)).leases).toEqual([]);
    await sendRelay(device, lease, commit(1), 403);
    await admin({ action: "resume", jobId: lease.jobId });
    const [fresh] = (await poll(device)).leases;
    expect(fresh.leaseId).not.toBe(lease.leaseId);
    expect(await sendRelay(device, fresh, restore)).toEqual({ archive: original, revision: 1 });
  });

  it("never downgrades on launch and never assigns a direct listener to a portable worker", async () => {
    const direct = await pair(["host", "pool", "failover"]);
    const primary = await pair(["host", "pool", "failover"], portable);
    await work(primary.token, { action: "leave" });
    await admin(run(app, primary.deviceId), 409);
    await admin(run(app), 409);
    await admin({ ...run(app, direct.deviceId), portable: true }, 403);
    await admin({ ...run(ai), portable: true }, 400);
    await admin(run(app, direct.deviceId));
    await work(direct.token, { action: "leave" });
    expect((await poll(primary)).leases).toEqual([]);
  });

  it("reserves the last destination slot before either writer drains", async () => {
    const a = await pair(["host"], portable);
    const b = await pair(["host"], portable);
    const c = await pair(["host"], portable);
    const first = await start(a);
    const second = await start(b);
    await admin({ action: "move", jobId: first.jobId, deviceId: c.deviceId });
    await admin({ action: "move", jobId: second.jobId, deviceId: c.deviceId }, 409);
    expect((await snapshot()).jobs.find(j => j.id === second.jobId)?.moving).toBeUndefined();
    expect((await poll(c)).leases).toEqual([]);
  });

  it("retries the original portable host when a compatible standby is full", async () => {
    const a = await pair(["host"], portable);
    const b = await pair(["host", "failover"], portable);
    const first = await start(a);
    await start(b);
    expect((await poll(a, [{ ...fence(first), status: "failed" }])).leases).toEqual([]);
    now += HEARTBEAT_MS;
    const [retry] = (await poll(a)).leases;
    expect((await sendRelay(a, retry, restore)).archive).toBe(original);
  });

  it("removes an unpublished first checkpoint and retries failed deletion after cancellation", async () => {
    const device = await pair(["host"], portable);
    const { job } = await admin(run(app, device.deviceId));
    await poll(device);
    await expect(transaction({ organizationId: "org" }, async state => {
      await saveCheckpoint("org", state.jobs[0], original, now);
      throw new Error("Lease expired before publication");
    })).rejects.toThrow("Lease expired");
    const files = join(directory, "device-data");
    const [name] = await readdir(files);
    expect(name).toBeTruthy();
    // Force unlink to fail for one transaction without relying on OS permissions.
    const file = join(files, name);
    await rename(file, file + ".held");
    await mkdir(file);
    await admin({ action: "cancel", jobId: job.id });
    await rm(file, { recursive: true });
    await rename(file + ".held", file);
    expect((await snapshot()).jobs[0].status).toBe("cancelled");
    expect(await readdir(files)).toEqual([]);
  });

  it.each([true, false])("rechecks reduced capacity during a move (drain issued %s)", async draining => {
    const a = await pair(["host"], portable);
    const b = await pair(["host", "delegate"], { machine: { portable: true, slots: 2 } });
    const first = await start(a);
    const { jobId } = first;
    await start(b);
    await admin({ action: "move", jobId, deviceId: b.deviceId });
    if (draining) {
      expect(await sendRelay(a, first, { action: "next", revision: 1 })).toEqual({ drain: true });
    }
    b.machine.slots = 1;
    expect((await poll(b)).leases).toHaveLength(1);
    expect((await admin(run(ai, b.deviceId))).job.status).toBe("queued");
    if (draining) {
      // The final commit races the capacity loss. Reacquire a fresh lease
      // on the original host, without losing the final checkpoint.
      await sendRelay(a, first, { ...commit(1, updated), drain: true });
      const [fresh] = (await poll(a)).leases;
      expect(fresh.leaseId).not.toBe(first.leaseId);
      expect(await sendRelay(a, fresh, restore)).toEqual({ revision: 2, archive: updated });
      await sendRelay(a, fresh, commit(2));
    } else {
      expect((await poll(a)).leases[0].leaseId).toBe(first.leaseId);
    }
    const app = (await snapshot()).jobs.find(job => job.id === jobId);
    expect(app).toMatchObject({ status: "ready", deviceId: a.deviceId });
    expect(app?.moving).toBeUndefined();
    expect((await poll(b)).leases).toHaveLength(1);
  });

  it("keeps the current writer if the device is resumed before picking up its drain", async () => {
    const host = await pair(["host"], portable);
    const lease = await start(host);
    await admin({ action: "drain", deviceId: host.deviceId });
    expect((await snapshot()).jobs[0].moving).toBe(true);
    await admin({ ...approve(host.deviceId, ["host"]), action: "configure" });
    expect((await snapshot()).jobs[0].moving).toBeUndefined();
    expect((await poll(host)).leases[0].leaseId).toBe(lease.leaseId);
    await sendRelay(host, lease, commit(1, updated));
  });
});
