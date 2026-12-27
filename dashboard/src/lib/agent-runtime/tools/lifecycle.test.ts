import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ServiceContextNode, UnifiedContextSnapshot } from "../../context-graph/types";
import { AgentError } from "../errors";
import { DRIVER_IDS } from "../types";
import type { ToolContext } from "./contract";
import { lifecycleStamp, lifecycleTools, rollbackStamp } from "./lifecycle";

const api = vi.hoisted(() => ({
  applicationAction: vi.fn(), composeAction: vi.fn(), databaseAction: vi.fn(), rollbackToDeployment: vi.fn(),
  createProject: vi.fn(), listProjects: vi.fn(), loadWorkspace: vi.fn(), request: vi.fn(),
}));
const team = vi.hoisted(() => ({
  retireTeamProject: vi.fn(), restoreTeamProject: vi.fn(), completeTeamProject: vi.fn(),
}));
const stateVersion = vi.hoisted(() => vi.fn());
vi.mock("../actions", () => ({
  reviewServiceState: async () => ({ detail: { env: "KEY=one" }, version: stateVersion }),
}));
vi.mock("server-only", () => ({}));
vi.mock("../../dokploy", () => api);
vi.mock("../../team/access", () => team);
vi.mock("../../docker", () => ({ listRuntimeStates: async () => ({ swarm: new Map(), compose: new Map() }) }));

const scope = { projectId: "p", environmentId: "e" };
const app = { app: "Store" };
const restart = { ...app, action: "restart" };
const selected = { project: "Home" };
const secret = "credential-canary";
const denied = { status: 403 };

function project(preview: Record<string, unknown> = {}) {
  return {
    projectId: "p", organizationId: "org", name: "Home",
    environments: [
      { environmentId: "e", name: "production", isDefault: true },
      { environmentId: "other", name: "preview", isDefault: false, ...preview },
    ],
  };
}

function inventory(...versions: ReturnType<typeof project>[]) {
  let index = 0;
  api.request.mockImplementation(async (path: string) => {
    if (path === "project.all") return [project()];
    if (path === "project.one?projectId=p") return versions[Math.min(index++, versions.length - 1)];
    if (path === "user.get") return { organizationId: "org", role: "owner" };
    if (path === "project.remove") return {};
    throw new Error("Unexpected endpoint");
  });
}

const writes = () => api.request.mock.calls.filter(([, init]) => init?.method === "POST");

function service(overrides: Record<string, unknown> = {}) {
  return {
    ...scope, id: "id", kind: "application", name: "Store", appName: "store-runtime",
    status: "done", env: secret, deployments: [], ...overrides,
  };
}

function context(overrides: Partial<ToolContext> = {}, nodeOverrides: Partial<ServiceContextNode> = {}): ToolContext {
  const node: ServiceContextNode = {
    trust: "data-only", serviceId: "id", kind: "application", environmentId: "e", status: "done",
    name: "Store", appName: "store-runtime", health: "running", deployments: [], envShape: [], domains: [],
    sourceType: "docker", dockerImage: null, pending: { status: "unavailable", count: null }, ...nodeOverrides,
  };
  return {
    ...scope, actorId: "actor", projectName: "Home", organizationId: "org", role: "owner", driverId: "local-ollama",
    sessionId: "session", callId: "call", environment: () => "e", requestStatus: () => undefined,
    snapshot: { scope, services: [node] } as UnifiedContextSnapshot,
    signal: new AbortController().signal, fields: {}, service: vi.fn(() => node),
    redact: text => text.replaceAll(secret, "[REDACTED]"), ...overrides,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  stateVersion.mockResolvedValue("reviewed");
  api.listProjects.mockResolvedValue([project()]);
  api.loadWorkspace.mockResolvedValue({ services: [service()] });
  team.retireTeamProject.mockResolvedValue("fence");
  team.restoreTeamProject.mockResolvedValue(undefined);
  team.completeTeamProject.mockResolvedValue(undefined);
  inventory(project());
});

describe("service lifecycle", () => {
  it.each(["app_power", "deploy_again"] as const)("rechecks the service version at %s dispatch", async name => {
    const expectedStamp = await lifecycleStamp(name, restart, context());
    expect(stateVersion).toHaveBeenCalledWith(name === "deploy_again" ? "KEY=one" : undefined);
    stateVersion.mockResolvedValueOnce("rotated");
    await expect(lifecycleTools[name](restart, context({ expectedStamp }))).rejects.toMatchObject({ status: 409 });
    expect(api.applicationAction).not.toHaveBeenCalled();
  });

  it.each([...DRIVER_IDS, "ai-saved", "pool-device", "builtin"] as const)("deploys the same selected target for %s", async driverId => {
    const ctx = context({ driverId, role: "editor" });
    const result = await lifecycleTools.deploy_again(app, ctx);
    expect(ctx.service).toHaveBeenCalledWith(app.app);
    expect(api.loadWorkspace).toHaveBeenCalledWith({ scope, serviceIds: ["id"], includeRuntime: false });
    expect(api.applicationAction.mock.calls).toEqual([["id", "deploy"]]);
    expect(result).toMatchObject({ ok: true, text: expect.stringMatching(/accepted.*check_app/) });
    expect(result.text).not.toContain(secret);
  });

  it.each(["viewer", "member", "unknown"] as const)("requires edit authority for every mutation (%s)", async role => {
    for (const handler of Object.values(lifecycleTools)) {
      await expect(handler(restart, context({ role }))).rejects.toMatchObject(denied);
    }
    expect(api.loadWorkspace).not.toHaveBeenCalled();
    expect(api.listProjects).not.toHaveBeenCalled();
  });

  it("rejects an ambiguous reference, inconsistent grant, or a service outside the selected environment before reading it", async () => {
    const service = () => { throw new AgentError(400, "Ambiguous target."); };
    await expect(lifecycleTools.delete_app(app, context({ service }))).rejects.toMatchObject({ status: 400 });
    await expect(lifecycleTools.delete_app(app, context({ projectId: "other" }))).rejects.toMatchObject(denied);
    await expect(lifecycleTools.delete_app(app, context({}, { environmentId: "other" }))).rejects.toMatchObject(denied);
    expect(api.loadWorkspace).not.toHaveBeenCalled();
    expect(api.applicationAction).not.toHaveBeenCalled();
  });

  it.each([
    { projectId: "other" }, { environmentId: "other" }, { id: "other" }, { kind: "compose" },
    { name: "renamed" }, { appName: "replacement" },
  ])("refuses a stale service (%j)", async change => {
    api.loadWorkspace.mockResolvedValue({ services: [service(change)] });
    await expect(lifecycleTools.delete_app(app, context())).rejects.toMatchObject(denied);
    expect(api.applicationAction).not.toHaveBeenCalled();
    expect(api.composeAction).not.toHaveBeenCalled();
  });

  it("requires exactly one current target with a matching engine", async () => {
    const ctx = context({}, { kind: "database", engine: "redis" });
    const db = service({ kind: "database", engine: "redis" });
    for (const services of [[], [db, db], [{ ...db, engine: "postgres" }]]) {
      api.loadWorkspace.mockResolvedValue({ services });
      await expect(lifecycleTools.app_power(restart, ctx)).rejects.toMatchObject(denied);
    }
    expect(api.databaseAction).not.toHaveBeenCalled();
  });

  it("stops then starts a Compose app under the original ID, with a fresh check between writes", async () => {
    api.loadWorkspace.mockResolvedValue({ services: [service({ kind: "compose" })] });
    const ctx = context({}, { kind: "compose" });
    expect(await lifecycleTools.app_power(restart, ctx)).toMatchObject({ ok: true });
    expect(api.composeAction.mock.calls).toEqual([["id", "stop"], ["id", "start"]]);
    expect(api.loadWorkspace.mock.calls).toEqual([
      [{ scope, includeRuntime: true, serviceIds: ["id"] }], [{ scope, includeRuntime: true, serviceIds: ["id"] }],
    ]);
    expect(api.loadWorkspace.mock.invocationCallOrder[1]).toBeGreaterThan(api.composeAction.mock.invocationCallOrder[0]);
  });

  it("reports a partial restart if the service moves or the start RPC fails", async () => {
    api.loadWorkspace.mockResolvedValueOnce({ services: [service()] }).mockResolvedValueOnce({ services: [] });
    expect(await lifecycleTools.app_power(restart, context())).toMatchObject({ ok: false, text: expect.stringContaining("may be offline") });
    expect(api.applicationAction.mock.calls).toEqual([["id", "stop"]]);
    api.applicationAction.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error(secret));
    const result = await lifecycleTools.app_power(restart, context());
    expect(result.ok).toBe(false);
    expect(result.text).not.toContain(secret);
    expect(api.applicationAction).toHaveBeenCalledTimes(3);
  });

  it("does not start after cancellation between restart steps", async () => {
    const controller = new AbortController();
    api.applicationAction.mockImplementationOnce(async () => controller.abort());
    const result = await lifecycleTools.app_power(restart, context({ signal: controller.signal }));
    expect(result.ok).toBe(false);
    expect(api.applicationAction.mock.calls).toEqual([["id", "stop"]]);
  });

  it("does not cycle a stopped app twice, but can stop a crashing database", async () => {
    api.loadWorkspace.mockResolvedValue({ services: [service({ runtime: { health: "not-running", desired: 0 } })] });
    expect((await lifecycleTools.app_power({ ...app, action: "stop" }, context())).ok).toBe(false);
    expect((await lifecycleTools.app_power(restart, context())).ok).toBe(true);
    expect(api.applicationAction.mock.calls).toEqual([["id", "start"]]);
    const db = { kind: "database", engine: "postgres" } as const;
    api.loadWorkspace.mockResolvedValue({ services: [service({ ...db, runtime: { health: "not-running", desired: 1 } })] });
    const ctx = context({}, db);
    expect((await lifecycleTools.app_power({ ...app, action: "stop" }, ctx)).ok).toBe(true);
    expect((await lifecycleTools.app_power({ ...app, action: "start" }, ctx)).ok).toBe(true);
    expect((await lifecycleTools.delete_app(app, ctx)).ok).toBe(true);
    expect(api.databaseAction.mock.calls).toEqual([["postgres", "id", "stop"], ["postgres", "id", "start"], ["postgres", "id", "remove"]]);
  });

  it("does not send unsupported power actions, repeat a start, or report a failed removal as confirmed", async () => {
    api.loadWorkspace.mockResolvedValue({ services: [service({ runtime: { health: "running" } })] });
    for (const action of ["remove", "start"]) expect((await lifecycleTools.app_power({ ...app, action }, context())).ok).toBe(false);
    api.applicationAction.mockRejectedValueOnce(new Error(secret));
    const result = await lifecycleTools.delete_app(app, context());
    expect(result.ok).toBe(false);
    expect(result.text).not.toContain(secret);
    expect(api.applicationAction.mock.calls).toEqual([["id", "remove"]]);
  });
});

function release(day: number, rollbackId: string | null, status = "done") {
  return { createdAt: new Date(Date.UTC(2026, 0, day)).toISOString(), deploymentId: "d" + day, rollbackId, status };
}

describe("application rollback", () => {
  it("rejects changes to the deployment settings even if the image handle is unchanged", async () => {
    api.loadWorkspace.mockResolvedValue({ services: [service({ deployments: [release(1, "old"), release(2, "current")] })] });
    const expectedStamp = await rollbackStamp(app, context());
    stateVersion.mockResolvedValueOnce("rotated");
    await expect(lifecycleTools.roll_back(app, context({ expectedStamp }))).rejects.toMatchObject({ status: 409 });
    expect(api.rollbackToDeployment).not.toHaveBeenCalled();
  });

  it("keeps upstream error details out of a failed review", async () => {
    api.loadWorkspace.mockRejectedValueOnce(new Error(secret));
    await expect(rollbackStamp(app, context())).rejects.toMatchObject({
      status: 409, message: expect.stringMatching(/Could not verify the rollback image/),
    });
  });

  it("uses the earlier successful saved image from the app, excluding unrecorded and failed builds", async () => {
    const deployments = [release(2, "previous"), release(1, "older"), release(5, "current"), release(3, null), release(4, "bad", "error")];
    api.loadWorkspace.mockResolvedValue({ services: [service({ deployments, sourceType: "drop" })] });
    const expectedStamp = await rollbackStamp(app, context());
    expect(expectedStamp).toMatch(/^[a-f0-9]{64}$/);
    const result = await lifecycleTools.roll_back({ ...app, rollbackId: "foreign" }, context({ expectedStamp }));
    expect(result.ok).toBe(true);
    expect(api.rollbackToDeployment.mock.calls).toEqual([["previous"]]);
    expect(result.text).not.toMatch(/previous|foreign|canary/);
  });

  it("invalidates a review if the image handle changes even when the deployment summary stays identical", async () => {
    const versions = (handle: string) => ({ services: [service({ deployments: [release(1, handle), release(2, "current")] })] });
    api.loadWorkspace.mockResolvedValueOnce(versions("reviewed")).mockResolvedValueOnce(versions("changed"));
    const expectedStamp = await rollbackStamp(app, context());
    await expect(lifecycleTools.roll_back(app, context({ expectedStamp }))).rejects.toMatchObject({ status: 409 });
    expect(api.rollbackToDeployment).not.toHaveBeenCalled();
  });

  it.each([
    { deployments: [] },
    { deployments: [release(1, "only")] },
    { deployments: [release(1, "a"), release(2, "a")] },
    { deployments: [release(1, "a"), { ...release(1, "b"), deploymentId: "d2" }] },
    { deployments: [release(1, "a"), { ...release(2, "b"), createdAt: "" }] },
    { deployments: [release(1, "a"), release(2, "b"), release(3, "c", "queued")] },
  ])("refuses missing, ambiguous, or busy history %#", async data => {
    api.loadWorkspace.mockResolvedValue({ services: [service(data)] });
    await expect(rollbackStamp(app, context())).rejects.toMatchObject({ status: 409 });
    expect((await lifecycleTools.roll_back(app, context())).ok).toBe(false);
    expect(api.rollbackToDeployment).not.toHaveBeenCalled();
  });
});

describe("project lifecycle", () => {
  function emptyContext(overrides?: Partial<ToolContext>) {
    const ctx = context(overrides);
    ctx.snapshot.services = [];
    return ctx;
  }

  it("checks the workspace and duplicate names before creating a project without switching scope", async () => {
    const ctx = context();
    for (const name of [null, "   ", " home ", "p", "new/name", "x".repeat(61), secret, "sy_team_123456789abcdefghi"]) {
      expect((await lifecycleTools.make_project({ name }, ctx)).ok).toBe(false);
    }
    expect((await lifecycleTools.make_project({ name: "  Étude  " }, ctx)).ok).toBe(true);
    expect(api.createProject.mock.calls).toEqual([["Étude"]]);
    expect(ctx.projectId).toBe("p");
  });

  it("refuses another project, ambiguous name or stale project identity", async () => {
    api.listProjects.mockResolvedValue([project(), { ...project(), projectId: "other" }]);
    expect((await lifecycleTools.delete_project({ project: "other" }, context())).ok).toBe(false);
    expect((await lifecycleTools.delete_project(selected, context())).ok).toBe(false);
    api.listProjects.mockResolvedValue([{ ...project(), name: "Changed" }]);
    await expect(lifecycleTools.delete_project(selected, context())).rejects.toMatchObject(denied);
    expect(api.request).not.toHaveBeenCalled();
  });

  it("requires current owner or admin authority in both the conversation and Dokploy", async () => {
    await expect(lifecycleTools.delete_project(selected, context({ role: "editor" }))).rejects.toMatchObject(denied);
    expect(api.request).not.toHaveBeenCalled();
    api.request.mockResolvedValueOnce([project()]).mockResolvedValueOnce(project())
      .mockResolvedValueOnce({ role: "editor", organizationId: "org" });
    await expect(lifecycleTools.delete_project(selected, context())).rejects.toMatchObject(denied);
    expect(writes()).toEqual([]);
  });

  it.each(["applications", "compose", "postgres", "mysql", "mariadb", "mongo", "redis", "libsql"])(
    "refuses a project containing %s in a different environment", async collection => {
      inventory(project({ [collection]: [{ name: secret }] }));
      const result = await lifecycleTools.delete_project(selected, emptyContext());
      expect(result.ok).toBe(false);
      expect(result.text).not.toContain(secret);
      expect(team.retireTeamProject).not.toHaveBeenCalled();
      expect(writes()).toEqual([]);
    },
  );

  it("fails closed if a service is still visible to the chat or the full inventory omits an environment", async () => {
    expect((await lifecycleTools.delete_project(selected, context())).ok).toBe(false);
    const partial = project();
    partial.environments.pop();
    inventory(partial);
    await expect(lifecycleTools.delete_project(selected, emptyContext())).rejects.toMatchObject({ status: 409 });
    expect(writes()).toEqual([]);
  });

  it("never deletes a service that appeared after the empty inventory was reviewed", async () => {
    const changed = project({ libsql: [{ libsqlId: "hidden" }] });
    inventory(project(), changed);
    expect((await lifecycleTools.delete_project(selected, emptyContext())).ok).toBe(false);
    expect(team.retireTeamProject).not.toHaveBeenCalled();
    inventory(project(), project(), changed);
    expect((await lifecycleTools.delete_project(selected, emptyContext())).ok).toBe(false);
    expect(team.restoreTeamProject).toHaveBeenCalledWith("org", "p", "fence");
    expect(writes()).toEqual([]);
  });

  it.each(["p", "Home"])("deletes only the selected empty project by exact ID or name (%s), preserving the team fence", async ref => {
    const result = await lifecycleTools.delete_project({ project: ref }, emptyContext({ role: "admin" }));
    expect(result.ok).toBe(true);
    expect(writes()).toEqual([["project.remove", { method: "POST", body: { projectId: "p" } }]]);
    expect(team.retireTeamProject).toHaveBeenCalledWith("org", "p");
    expect(team.completeTeamProject).toHaveBeenCalledWith("org", "p", "fence");
  });
});
