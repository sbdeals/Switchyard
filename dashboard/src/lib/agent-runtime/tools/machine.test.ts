import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ServiceContextNode } from "../../context-graph/types";
import type { ToolContext } from "./contract";
import { machineTools, wallFingerprint } from "./machine";

const api = vi.hoisted(() => ({
  workspace: vi.fn(), project: vi.fn(), request: vi.fn(), stats: vi.fn(), volumes: vi.fn(),
  domain: vi.fn(), check: vi.fn(), disk: vi.fn(), read: vi.fn(), files: vi.fn(), cpu: vi.fn(),
}));
const docker = vi.hoisted(() => ({
  listServices: vi.fn(), listContainers: vi.fn(), listNetworks: vi.fn(), getService: vi.fn(),
  getNetwork: vi.fn(), update: vi.fn(), connect: vi.fn(), disconnect: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("dockerode", () => ({ default: function Docker() { return docker; } }));
vi.mock("../../project-settings-server", () => ({ getProjectSettings: api.project }));
vi.mock("../../dokploy", () => ({ loadWorkspace: api.workspace, request: api.request }));
vi.mock("../../docker", () => ({ readServiceStats: api.stats }));
vi.mock("../../volume-usage.server", () => ({ readServiceVolumes: api.volumes }));
vi.mock("../../domain-status-access", () => ({ resolveOwnedDomain: api.domain }));
vi.mock("../../domain-status-network", () => ({ checkDomainStatus: api.check }));
vi.mock("node:os", async importOriginal => ({
  ...await importOriginal<typeof import("node:os")>(), cpus: api.cpu, freemem: () => 1024, totalmem: () => 4096, uptime: () => 123,
}));
vi.mock("node:fs/promises", async importOriginal => ({
  ...await importOriginal<typeof import("node:fs/promises")>(), statfs: api.disk, readFile: api.read, readdir: api.files,
}));

const scope = { projectId: "p", environmentId: "e" };
const node = (extra: Partial<ServiceContextNode> = {}): ServiceContextNode => ({
  serviceId: "app", name: "Web", appName: "web-abc", kind: "application", environmentId: "e", health: "running",
  status: "done", trust: "data-only", deployments: [], domains: [], dockerImage: null, sourceType: "docker",
  envShape: [], pending: { status: "unavailable", count: null }, ...extra,
});
function context(services = [node()], overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    ...scope, actorId: "user", organizationId: "org", role: "owner", projectName: "Shop", sessionId: "s",
    driverId: "gemini-cli", environment: vi.fn(), callId: "call", fields: {}, requestStatus: vi.fn(),
    service: vi.fn(), snapshot: { scope, services } as ToolContext["snapshot"],
    signal: new AbortController().signal, redact: s => s.replaceAll("sensitive", "[redacted]"), ...overrides,
  };
}

const domain = { domainId: "d", host: "test.example", path: "/", https: true };
const service = { ...scope, id: "app", kind: "application", appName: "web-abc", serverId: null, domains: [domain] };

beforeEach(() => {
  vi.resetAllMocks();
  api.workspace.mockResolvedValue({ services: [service] });
  api.disk.mockResolvedValue({ blocks: 100, bfree: 51, bavail: 50, bsize: 1024 });
  api.read.mockResolvedValue("");
  api.files.mockResolvedValue([]);
  api.cpu.mockReturnValueOnce([{ times: { user: 10, idle: 20 } }]).mockReturnValue([{ times: { user: 20, idle: 50 } }]);
  api.domain.mockResolvedValue({ ...domain, serviceType: "application", serviceId: "app", expectedIps: [] });
  api.check.mockResolvedValue({ level: "ok", reasons: [], reachability: { statusCode: 200 } });
});

describe("machine_status", () => {
  it("reports current processor, available memory, filesystem space and hardware without inspecting apps", async () => {
    api.files.mockImplementation(async path => ({
      "/sys/class/hwmon": ["hwmon1"], "/sys/class/hwmon/hwmon1": ["temp1_input"], "/sys/class/drm": ["card0"],
    })[path] ?? []);
    api.read.mockImplementation(async path => ({
      "/proc/meminfo": "MemAvailable: 2 kB\n", "/sys/class/hwmon/hwmon1/name": "coretemp",
      "/sys/class/hwmon/hwmon1/temp1_input": "42000", "/sys/class/drm/card0/device/gpu_busy_percent": "50",
    })[path] ?? "");
    const { text } = await machineTools.machine_status({}, context());
    for (const expected of ["25% busy", "2 KiB of 4 KiB", "49 KiB of 99 KiB", "42 °C", "card0 50% busy", "123 seconds"]) {
      expect(text).toContain(expected);
    }
    expect(api.workspace).not.toHaveBeenCalled();
  });

  it("limits detailed memory reads to unambiguous, authorized local apps", async () => {
    const other = node({ serviceId: "remote", appName: "remote-123", name: "Remote" });
    api.workspace.mockResolvedValue({ services: [service, { ...service, id: "remote", appName: "remote-123", serverId: "elsewhere" }] });
    api.stats.mockResolvedValue({ status: "running", sample: { memUsed: 50 * 1024 ** 2 } });
    const result = await machineTools.machine_status({ details: "memory" }, context([node(), other]));
    expect(result.text).toContain("Web uses 50 MiB");
    expect(result.text).toContain("unknown for 1");
    expect(api.stats).toHaveBeenCalledExactlyOnceWith("web-abc", new Set(["web-abc"]));
    expect(api.workspace).toHaveBeenCalledWith({ scope, serviceIds: ["app", "remote"], includeRuntime: false });
  });

  it("deduplicates volume sizes and keeps unavailable measurements unknown", async () => {
    api.disk.mockRejectedValue(new Error("private filesystem"));
    api.volumes.mockResolvedValue({ usageAvailable: true, usage: [1, 2].map(() => ({ dockerName: "sensitive", sizeBytes: 1024 })) });
    const { text } = await machineTools.machine_status({ details: "disk" }, context());
    expect(text).toContain("filesystem unknown");
    expect(text).toContain("Web uses 1 KiB");
    expect(text).not.toMatch(/private|sensitive/);
    api.volumes.mockRejectedValue(new Error("sensitive"));
    expect((await machineTools.machine_status({ details: "disk" }, context())).text).toContain("unknown for 1");
  });

  it("denies stale service identity and an aborted or mismatched scope", async () => {
    api.workspace.mockResolvedValue({ services: [{ ...service, environmentId: "elsewhere" }] });
    await expect(machineTools.machine_status({ details: "memory" }, context())).rejects.toMatchObject({ status: 403 });
    await expect(machineTools.machine_status({}, context([], { projectId: "other" }))).rejects.toMatchObject({ status: 403 });
    await expect(machineTools.machine_status({}, context([], { signal: AbortSignal.abort() }))).rejects.toThrow();
    expect(api.stats).not.toHaveBeenCalled();
  });

  it.each(["editor", "viewer", "member", "unknown"] as const)("rejects host reads by a %s", async role => {
    const ctx = context([], { role });
    await expect(machineTools.machine_status({}, ctx)).rejects.toMatchObject({ status: 403 });
    await expect(machineTools.open_problems({}, ctx)).rejects.toMatchObject({ status: 403 });
    expect(api.cpu).not.toHaveBeenCalled();
    expect(api.disk).not.toHaveBeenCalled();
  });

  it("propagates lost authorization but withholds backend exception text", async () => {
    api.workspace.mockRejectedValueOnce(Object.assign(new Error("sensitive"), { status: 403 }));
    await expect(machineTools.machine_status({ details: "disk" }, context())).rejects.toMatchObject({ status: 403 });
    api.workspace.mockRejectedValueOnce(new Error("sensitive"));
    const result = await machineTools.machine_status({ details: "disk" }, context());
    expect(result.ok).toBe(false);
    expect(result.text).not.toContain("sensitive");
  });
});

describe("open_problems", () => {
  it("combines runtime, deployment, disk, site and certificate observations", async () => {
    api.disk.mockResolvedValue({ blocks: 100, bfree: 5, bavail: 4, bsize: 1024 });
    api.check.mockResolvedValue({ level: "warning", reasons: ["Certificate expires in 2 days"], reachability: {} });
    const { text } = await machineTools.open_problems({}, context([
      node({ health: "degraded", status: "error", domains: [domain.host] }),
    ]));
    expect(text).toMatch(/degraded, last deployment failed/);
    expect(text).toContain("Certificate expires in 2 days");
    expect(text).toContain("Low disk space");
    expect(api.check).toHaveBeenCalledWith(expect.objectContaining({ host: domain.host }));
  });

  it("does not claim health for unavailable or blocked probes or disclose internal addresses", async () => {
    api.check.mockResolvedValue({ level: "warning", reasons: ["10.0.0.9"], reachability: { blockedAddress: "10.0.0.9" } });
    const { text } = await machineTools.open_problems({}, context([node({ health: "unavailable", domains: [domain.host] })]));
    expect(text).toContain("runtime health unknown");
    expect(text).toContain("availability unknown");
    expect(text).not.toMatch(/10\.0\.0\.9|No problems/);
  });

  it("never probes a changed host even when the stored domain ID is the same", async () => {
    api.domain.mockResolvedValue({ ...domain, host: "other.example" });
    await expect(machineTools.open_problems({}, context([node({ domains: [domain.host] })]))).rejects.toMatchObject({ status: 403 });
    expect(api.check).not.toHaveBeenCalled();
  });

  it("qualifies healthy results by the actual number of checks", async () => {
    expect((await machineTools.open_problems({}, context())).text).toMatch(/1 visible app, 0 website checks\.\nNo problems/);
  });
});

const shared = "dokploy-network";
const wall = "switchyard-wall-p";
const enable = { project: "Shop", walled: true };
const net = (Name: string) => ({ Name, Id: "docker-" + Name, Driver: "overlay", Scope: "swarm", Attachable: true });
const container = (Id: string, name: string, Labels = {}) => ({
  Id, Names: ["/" + name], Labels, State: "running", Image: Id === "router" ? "traefik:v3.8.0" : "application",
  NetworkSettings: { Networks: { [shared]: { NetworkID: "docker-" + shared } } as Record<string, unknown> },
});
const swarm = () => ({
  ID: "swarm-web", Version: { Index: 41 }, ServiceStatus: { RunningTasks: 1, DesiredTasks: 1 }, UpdateStatus: { State: "completed" },
  Spec: { Name: "web-abc", TaskTemplate: {
    Networks: [{ Target: "docker-" + shared, Aliases: ["web"] }], ContainerSpec: { Env: ["sensitive"] },
  } },
});

function world(item = node()) {
  const ctx = context([item]);
  const type = item.engine ?? item.kind;
  const key = type + "Id";
  const details = {
    ...scope, [key]: item.serviceId, appName: item.appName, serverId: null,
    domains: [] as { serviceName: string }[], networkIds: [] as string[], detachDokployNetwork: false,
  } as Record<string, unknown>;
  const project = { projectId: "p", name: "Shop", canDelete: true, environments: [
    { environmentId: "e", services: [{ id: item.serviceId, name: item.name, kind: type, appName: item.appName }] },
  ] };
  const networks = [net(shared)];
  const services = item.kind === "compose" ? [] : [swarm()];
  const containers = [container("router", "dokploy-traefik")];
  const writes: { path: string; body: Record<string, unknown> }[] = [];
  api.project.mockResolvedValue(project);
  api.request.mockImplementation(async (path, { method, body }) => {
    if (path === "network.all") return networks.slice(1).map(n => ({ name: n.Name, networkId: "saved-" + n.Name, serverId: null }));
    if (path === `${type}.one?${key}=${item.serviceId}`) return structuredClone(details);
    if (method === "POST") writes.push({ path, body });
    if (path === "network.create") networks.push(net(body.name));
    else if (path === type + ".update") Object.assign(details, body);
    else throw new Error("Unknown RPC");
  });
  docker.listNetworks.mockImplementation(async () => structuredClone(networks));
  docker.listServices.mockImplementation(async () => structuredClone(services));
  docker.listContainers.mockImplementation(async () => structuredClone(containers));
  docker.getService.mockImplementation(() => ({ update: docker.update }));
  docker.update.mockImplementation(async ({ _body }) => {
    services[0].Version.Index++;
    services[0].Spec = _body;
  });
  docker.getNetwork.mockImplementation((id: string) => ({
    connect: (body: { Container: string }) => docker.connect(id, body),
    disconnect: (body: { Container: string }) => docker.disconnect(id, body),
  }));
  docker.connect.mockImplementation(async (id, body) => {
    containers.find(c => c.Id === body.Container)!.NetworkSettings.Networks[id.slice(7)] = { NetworkID: id };
  });
  docker.disconnect.mockImplementation(async (id, body) => {
    delete containers.find(c => c.Id === body.Container)!.NetworkSettings.Networks[id.slice(7)];
  });
  const run = async (input = enable) => {
    ctx.expectedStamp = await wallFingerprint(input, ctx);
    return machineTools.wall_project(input, ctx);
  };
  return { ctx, project, details, containers, networks, services, writes, run };
}

describe("wall_project", () => {
  it("plans without a write, then moves the exact approved service in both directions", async () => {
    const { ctx, writes, run, services } = world();
    ctx.expectedStamp = await wallFingerprint(enable, ctx);
    expect(ctx.expectedStamp).toMatch(/^[a-f0-9]{64}$/);
    expect(writes).toHaveLength(0);
    expect(docker.update).not.toHaveBeenCalled();
    expect((await machineTools.wall_project(enable, ctx)).ok).toBe(true);
    expect(writes).toEqual([
      { path: "network.create", body: { name: wall, driver: "overlay", attachable: true } },
      { path: "application.update", body: { applicationId: "app", networkIds: ["saved-" + wall], detachDokployNetwork: true } },
    ]);
    expect(docker.connect).toHaveBeenCalledWith("docker-" + wall, expect.objectContaining({ Container: "router" }));
    const call = docker.update.mock.calls[0][0];
    expect(call._query).toEqual({ version: 41 });
    expect(call._body.TaskTemplate.ContainerSpec.Env).toEqual(["sensitive"]);
    expect(call._body.TaskTemplate.Networks).toEqual([{ Target: "docker-" + wall, Aliases: ["web"] }]);
    expect((await run({ project: "p", walled: false })).ok).toBe(true);
    expect(services[0].Spec.TaskTemplate.Networks).toEqual([{ Target: "docker-" + shared, Aliases: ["web"] }]);
    expect(writes.at(-1)?.body).toEqual({ applicationId: "app", networkIds: [], detachDokployNetwork: false });
  });

  it("uses the database engine and never redeploys pending changes or sends service credentials to Dokploy", async () => {
    const { run, writes } = world(node({ kind: "database", engine: "postgres" }));
    expect((await run()).ok).toBe(true);
    expect(writes.at(-1)).toMatchObject({ path: "postgres.update", body: { postgresId: "app" } });
    expect(JSON.stringify(writes)).not.toMatch(/sensitive|deploy/);
  });

  it("attaches a running app to both networks, moves the database once, then releases the old route", async () => {
    const { ctx, project, services, run } = world();
    const db = node({ name: "DB", serviceId: "db", appName: "db-123", kind: "database", engine: "postgres" });
    ctx.snapshot.services.push(db);
    project.environments[0].services.push({ id: "db", name: "DB", appName: "db-123", kind: "postgres" });
    const dbService = swarm();
    dbService.ID = "swarm-db";
    dbService.Spec.Name = db.appName;
    services.push(dbService);
    const saved = { ...scope, serverId: null, postgresId: "db", appName: db.appName };
    const rpc = api.request.getMockImplementation()!;
    api.request.mockImplementation(async (path, options) => {
      if (path === "postgres.one?postgresId=db") return structuredClone(saved);
      if (path === "postgres.update") return Object.assign(saved, options.body);
      return rpc(path, options);
    });
    docker.update.mockImplementation(async ({ _body }) => {
      const target = services.find(s => s.Spec.Name === _body.Name)!;
      target.Version.Index++;
      target.Spec = _body;
    });
    expect((await run()).ok).toBe(true);
    expect(docker.update.mock.calls.map(([{ _query, _body }]) =>
      [_body.Name, _query.version, _body.TaskTemplate.Networks.map((n: { Target: string }) => n.Target)])).toEqual([
      ["web-abc", 41, ["docker-" + shared, "docker-" + wall]],
      ["db-123", 41, ["docker-" + wall]],
      ["web-abc", 42, ["docker-" + wall]],
    ]);
  });

  it("keeps a raw Compose stack's internal worker off the project network", async () => {
    const { run, details, containers } = world(node({ kind: "compose" }));
    Object.assign(details, {
      sourceType: "raw", composeFile: "services:\n  web:\n    image: web\n  worker:\n    image: worker\n",
      domains: [{ serviceName: "web" }],
    });
    containers.push(container("front", "web-abc-web-1", { "com.docker.compose.project": "web-abc", "com.docker.compose.service": "web" }));
    expect((await run()).ok).toBe(true);
    expect(details.serviceNetworks).toEqual([
      expect.objectContaining({ serviceName: "web", networkIds: ["saved-switchyard-stack-app", "saved-" + wall] }),
      expect.objectContaining({ serviceName: "worker", networkIds: ["saved-switchyard-stack-app"] }),
    ]);
    expect(docker.disconnect).toHaveBeenCalledWith("docker-" + shared, expect.objectContaining({ Container: "front" }));
    expect((await run({ ...enable, walled: false })).ok).toBe(true);
    expect(details.serviceNetworks).toEqual([]);
  });

  it("refuses ambiguous or incomplete scope, stale roles and other project names before any changes", async () => {
    const { ctx, project, writes } = world();
    await expect(wallFingerprint(enable, { ...ctx, role: "editor" })).rejects.toMatchObject({ status: 403 });
    await expect(wallFingerprint({ ...enable, project: "wrong" }, ctx)).rejects.toMatchObject({ status: 403 });
    await expect(machineTools.wall_project(enable, ctx)).rejects.toMatchObject({ status: 409 });
    expect(api.project).not.toHaveBeenCalled();
    project.canDelete = false;
    await expect(wallFingerprint(enable, ctx)).rejects.toMatchObject({ status: 403 });
    project.canDelete = true;
    project.environments.push({ environmentId: "hidden", services: [] });
    await expect(wallFingerprint(enable, ctx)).rejects.toMatchObject({ status: 409 });
    expect(writes).toEqual([]);
    expect(docker.listServices).not.toHaveBeenCalled();
  });

  it("rejects an intervening Docker update, a new saved policy or a changed request", async () => {
    const { ctx, services, writes, details } = world();
    ctx.expectedStamp = await wallFingerprint(enable, ctx);
    await expect(machineTools.wall_project({ ...enable, walled: false }, ctx)).rejects.toMatchObject({ status: 409 });
    services[0].Version.Index++;
    await expect(machineTools.wall_project(enable, ctx)).rejects.toMatchObject({ status: 409 });
    details.networkIds = ["foreign-network"];
    await expect(wallFingerprint(enable, ctx)).rejects.toMatchObject({ status: 409 });
    expect(writes).toHaveLength(0);
  });

  it("rejects remote, mismatched and contaminated targets", async () => {
    const { ctx, details, networks, containers, writes } = world();
    details.serverId = "other";
    await expect(wallFingerprint(enable, ctx)).rejects.toMatchObject({ status: 409 });
    details.serverId = null;
    details.environmentId = "other";
    await expect(wallFingerprint(enable, ctx)).rejects.toMatchObject({ status: 403 });
    details.environmentId = "e";
    networks.push(net(wall));
    const outsider = container("foreign", "foreign");
    outsider.NetworkSettings.Networks[wall] = { NetworkID: "docker-" + wall };
    containers.push(outsider);
    await expect(wallFingerprint(enable, ctx)).rejects.toMatchObject({ status: 409 });
    expect(writes).toHaveLength(0);
  });

  it("requires actual task membership and a matching router image, even with matching labels or names", async () => {
    const { ctx, details, networks, containers } = world();
    details.domains = [{ host: "test.example" }];
    containers[0].Image = "unrelated";
    await expect(wallFingerprint(enable, ctx)).rejects.toMatchObject({ status: 409 });
    containers[0].Image = "traefik:v3.8.0";
    networks.push(net(wall));
    const outsider = container("other", "other", {
      "com.docker.swarm.service.id": "swarm-web", "com.docker.swarm.service.name": "web-abc",
    });
    outsider.NetworkSettings.Networks[wall] = { NetworkID: "docker-" + wall };
    containers.push(outsider);
    docker.listContainers.mockImplementation(async ({ filters }) => filters ? [] : structuredClone(containers));
    await expect(wallFingerprint(enable, ctx)).rejects.toMatchObject({ status: 409 });
  });

  it("does not touch services when the router changes during overlay creation", async () => {
    const { run, containers, writes } = world();
    docker.listContainers.mockImplementation(async () => {
      if (writes.length) containers[0].Id = "replacement";
      return structuredClone(containers);
    });
    expect((await run()).ok).toBe(false);
    expect(writes.map(w => w.path)).toEqual(["network.create"]);
    expect(docker.update).not.toHaveBeenCalled();
  });

  it("stops if project authority changes after the new router connection", async () => {
    const { project, run } = world();
    const connect = docker.connect.getMockImplementation()!;
    docker.connect.mockImplementation(async (...args) => {
      project.canDelete = false;
      return connect(...args);
    });
    expect((await run()).ok).toBe(false);
    expect(docker.update).not.toHaveBeenCalled();
  });

  it("never claims success after a failed move or surfaces backend details", async () => {
    const { run } = world();
    docker.update.mockRejectedValue(new Error("sensitive"));
    const result = await run();
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/Some changes may have taken effect/);
    expect(result.text).not.toContain("sensitive");
  });

  it("verifies a network connection actually happened", async () => {
    const { run } = world();
    docker.connect.mockResolvedValue(undefined);
    const result = await run();
    expect(result.ok).toBe(false);
    expect(docker.update).not.toHaveBeenCalled();
  });
});
