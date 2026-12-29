import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readReferenceEnvironment } from "./reference-environment";
import { variableValues } from "./shared-variables";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(), openSession: vi.fn(),
  redirect: new Error("NEXT_REDIRECT"),
}));
vi.mock("server-only", () => ({}));
vi.mock("./docker", () => ({}));
vi.mock("./session", () => ({
  SESSION_COOKIE: "pending-test-session", openSession: mocks.openSession,
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => ({ value: "sealed-test-session" }) }),
}));
vi.mock("next/navigation", () => ({
  redirect: () => { throw mocks.redirect; },
  unstable_rethrow: (error: unknown) => { if (error === mocks.redirect) throw error; },
}));

interface Deployment {
  deploymentId: string;
  status: string;
  title: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt?: string | null;
}
interface ApiCall { path: string; method: string; headers: Headers }

function installApi(env = "PORT=3000\nFIRST=original\nSECOND=original") {
  const app = {
    applicationId: "app-1", name: "Web", appName: "web-test", env,
    applicationStatus: "done", sourceType: "git", buildType: "nixpacks", command: "",
    dockerfile: "Dockerfile", dockerContextPath: null, dockerBuildStage: null,
    railpackVersion: "0.15.4", herokuVersion: "24", createEnvFile: false,
    buildArgs: "", buildSecrets: "", domains: [] as Record<string, unknown>[],
    ports: [] as Record<string, unknown>[], mounts: [] as Record<string, unknown>[],
    deployments: [{
      deploymentId: "original", status: "done", title: "Original deployment",
      createdAt: "2026-01-01T00:00:00Z", startedAt: "2026-01-01T00:00:01Z",
    }] as Deployment[],
  };
  const stack = {
    composeId: "stack-1", name: "Stack", appName: "stack-test", env: "", composeStatus: "done", composeType: "docker-compose",
    composeFile: "services: {}", domains: [{ domainId: "stack-domain", host: "old.test", port: 80, serviceName: "web" }] as Record<string, unknown>[],
    deployments: [...app.deployments],
  };
  const database = {
    postgresId: "db-1", name: "Postgres", appName: "postgres-test", postgresStatus: "done",
    databaseUser: "appuser", databaseName: "appdb", databasePassword: "old-test-password",
    externalPort: null, env: "",
  };
  const tree = [{
    projectId: "project-1", name: "Owned test project", env: "",
    environments: [{
      environmentId: "env-1", name: "production",
      applications: [{ applicationId: "app-1" }], postgres: [{ postgresId: "db-1" }],
      mysql: [], mariadb: [], mongo: [], redis: [], compose: [] as { composeId: string }[],
    }],
  }];
  const calls: ApiCall[] = [];
  const queuedEnvironments: string[] = [];
  mocks.fetch.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const procedure = url.pathname.replace(/^\/api\//, "") + url.search;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
    calls.push({ path: procedure, method: init?.method ?? "GET", headers: new Headers(init?.headers) });
    if (procedure === "project.all") return Response.json(tree);
    if (procedure === "application.one?applicationId=app-1") return Response.json(app);
    if (procedure === "compose.one?composeId=stack-1") return Response.json(stack);
    if (procedure === "domain.one?domainId=stack-domain") return Response.json(stack.domains[0]);
    if (procedure === "postgres.one?postgresId=db-1") return Response.json(database);
    if (procedure === "environment.one?environmentId=env-1") return Response.json({ env: "" });
    if (["application.saveEnvironment", "application.saveBuildType", "application.update"].includes(procedure)) {
      Object.assign(app, body);
      return Response.json(true);
    }
    if (procedure === "port.create") {
      app.ports.push({ ...body, portId: `port-${app.ports.length + 1}` });
      return Response.json(true);
    }
    if (procedure === "port.delete") {
      app.ports = app.ports.filter((port) => port.portId !== body.portId);
      return Response.json(true);
    }
    if (procedure === "mounts.create") {
      app.mounts.push({ ...body, mountId: `mount-${app.mounts.length + 1}` });
      return Response.json(true);
    }
    if (procedure === "mounts.update") {
      Object.assign(app.mounts.find((mount) => mount.mountId === body.mountId)!, body);
      return Response.json(true);
    }
    if (procedure === "mounts.remove") {
      app.mounts = app.mounts.filter((mount) => mount.mountId !== body.mountId);
      return Response.json(true);
    }
    if (procedure === "domain.create") {
      app.domains.push({ ...body, domainId: `domain-${app.domains.length + 1}` });
      return Response.json(true);
    }
    if (procedure === "domain.update") {
      Object.assign(stack.domains[0], body);
      return Response.json(true);
    }
    if (procedure === "domain.delete") {
      stack.domains = [];
      return Response.json(true);
    }
    if (["postgres.saveEnvironment", "postgres.update"].includes(procedure)) {
      Object.assign(database, body);
      return Response.json(true);
    }
    // Dokploy restarts a database, but writes no deployment record for it.
    if (procedure === "postgres.deploy") return Response.json(true);
    if (procedure === "application.deploy" || procedure === "application.redeploy") {
      queuedEnvironments.push(app.env);
      return Response.json(true);
    }
    throw new Error(`Unexpected mocked API request: ${procedure}`);
  });
  return { app, stack, tree, database, calls, queuedEnvironments, mutations: () => calls.filter((call) => call.method === "POST") };
}

let directory: string;

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.fetch.mockReset();
  mocks.openSession.mockReturnValue({ dokployCookie: "current-test-user-cookie" });
  vi.stubGlobal("fetch", mocks.fetch);
  directory = await mkdtemp(path.join(process.cwd(), ".pending-change-actions-test-"));
  vi.stubEnv("SWITCHYARD_PENDING_CHANGES_DIR", directory);
  vi.stubEnv("SWITCHYARD_BUILDER_STATE_DIR", path.join(directory, "builders"));
  vi.stubEnv("DOKPLOY_URL", "http://dokploy.test");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-02T00:00:00Z"));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

describe("saved deployment changes", () => {
  it("persists two changed variables across a module reload and exposes them on workspace services without deploying", async () => {
    const state = installApi();
    const { saveApplicationEnvAction } = await import("../app/actions");
    const { loadWorkspace } = await import("./dokploy");
    await loadWorkspace({ includeRuntime: false });

    vi.setSystemTime(new Date("2026-01-02T00:00:01Z"));
    expect(await saveApplicationEnvAction("app-1", "PORT=3000\nFIRST=private-new-first\nSECOND=private-new-second")).toMatchObject({ ok: true });
    const saved = (await loadWorkspace({ includeRuntime: false })).services.find((service) => service.id === "app-1");
    expect(saved?.pendingChanges).toMatchObject({ count: 2 });
    expect(state.mutations().map((call) => call.path)).toEqual(["application.saveEnvironment"]);
    expect(state.queuedEnvironments).toEqual([]);
    for (const call of state.calls) expect(call.headers.get("Cookie")).toBe("current-test-user-cookie");

    vi.resetModules();
    const { readPendingChanges } = await import("./pending-changes-server");
    expect(await readPendingChanges("application", "app-1", state.app)).toEqual(saved?.pendingChanges);
    const metadata = (await Promise.all((await readdir(directory)).map((file) => readFile(path.join(directory, file), "utf8")))).join("");
    expect(metadata).not.toContain("private-new");
    expect(metadata).not.toContain("FIRST");
    expect(metadata).not.toContain("current-test-user-cookie");
  });

  it("does not count no-op saves and removes a reverted variable from the pending count", async () => {
    const original = "PORT=3000\nFIRST=original\nSECOND=original";
    const state = installApi(original);
    const { saveApplicationEnvAction } = await import("../app/actions");
    const { readPendingChanges } = await import("./pending-changes-server");

    expect(await saveApplicationEnvAction("app-1", original)).toMatchObject({ ok: true });
    expect(await readPendingChanges("application", "app-1", state.app)).toMatchObject({ count: 0 });
    vi.setSystemTime(new Date("2026-01-02T00:00:01Z"));
    expect(await saveApplicationEnvAction("app-1", "PORT=3000\nFIRST=changed\nSECOND=original")).toMatchObject({ ok: true });
    expect(await readPendingChanges("application", "app-1", state.app)).toMatchObject({ count: 1 });
    vi.setSystemTime(new Date("2026-01-02T00:00:02Z"));
    expect(await saveApplicationEnvAction("app-1", original)).toMatchObject({ ok: true });
    expect(await readPendingChanges("application", "app-1", state.app)).toMatchObject({ count: 0 });
    expect(state.queuedEnvironments).toEqual([]);
  });

  it("marks only the affected service unavailable and refuses saves without replacing a damaged record", async () => {
    const state = installApi();
    const { saveApplicationEnvAction } = await import("../app/actions");
    const { loadWorkspace } = await import("./dokploy");
    const original = state.app.env;
    await loadWorkspace({ includeRuntime: false });
    const file = path.join(directory, (await readdir(directory))[0]);
    const intact = await readFile(file, "utf8");
    await writeFile(file, "private-corrupted-secret");

    state.tree[0].environments[0].compose.push({ composeId: "stack-1" });
    const { services } = await loadWorkspace({ includeRuntime: false });
    expect(services.find(({ id }) => id === "app-1")?.pendingChanges).toEqual({ unavailable: true });
    expect(services.find(({ id }) => id === "stack-1")?.pendingChanges).toMatchObject({ count: 0 });
    expect(await saveApplicationEnvAction("app-1", "PORT=3000\nFIRST=changed")).toEqual({
      ok: false, error: "Could not record deployment changes. Check dashboard data storage and try again.",
    });
    expect(state.mutations()).toEqual([]);
    expect(state.app.env).toBe(original);
    expect(await readFile(file, "utf8")).toBe("private-corrupted-secret");

    await writeFile(file, intact);
    vi.setSystemTime(new Date("2026-01-02T00:00:01Z"));
    state.app.env += "\nEXTERNAL=added";
    const restored = (await loadWorkspace({ includeRuntime: false })).services.find(({ id }) => id === "app-1");
    expect(restored?.pendingChanges).toMatchObject({ count: 1 });
  });

  it("tracks build settings, command and published ports as saved changes, but not a domain, which works at once", async () => {
    const state = installApi();
    const { saveAppBuildTypeAction, updateApplicationAction, createPortAction, createDomainAction } = await import("../app/actions");
    const { readPendingChanges } = await import("./pending-changes-server");

    expect(await saveAppBuildTypeAction("app-1", { buildType: "railpack" })).toEqual({ ok: true });
    expect(await readPendingChanges("application", "app-1", state.app)).toMatchObject({ count: 1 });
    expect(await updateApplicationAction("app-1", { command: "npm start" })).toEqual({ ok: true });
    expect(await createPortAction("app-1", 8080, 3000, "tcp", "host")).toEqual({ ok: true });
    expect(await createDomainAction("app-1", {
      host: "example.test", port: 3000, https: false, certificateType: "none",
    })).toEqual({ ok: true });
    expect(await readPendingChanges("application", "app-1", state.app)).toMatchObject({ count: 3 });
    expect(state.queuedEnvironments).toEqual([]);
  });

  it("shows no count for databases, whose finished deployments Dokploy does not report", async () => {
    installApi();
    const { lifecycleAction, saveEnvironmentAction, updateDatabaseAction } = await import("../app/actions");
    const { loadWorkspace } = await import("./dokploy");
    const pending = async () => (await loadWorkspace({ includeRuntime: false })).services.find(({ id }) => id === "db-1")?.pendingChanges?.count ?? 0;

    expect(await pending()).toBe(0);
    vi.setSystemTime(new Date("2026-01-02T00:00:01Z"));
    expect(await saveEnvironmentAction("postgres", "db-1", "TZ=UTC")).toEqual({ ok: true, env: "TZ=UTC" });
    expect(await pending()).toBe(0);
    vi.setSystemTime(new Date("2026-01-02T00:00:02Z"));
    expect(await lifecycleAction("postgres", "db-1", "deploy")).toEqual({ ok: true });
    vi.setSystemTime(new Date("2026-01-02T00:00:03Z"));
    expect(await pending()).toBe(0);
    expect(await updateDatabaseAction("postgres", "db-1", { memoryLimit: "1" })).toEqual({ ok: true });
    expect(await pending()).toBe(0);
  });

  it("retains changes through queued and failed deployments, and clears only the configuration included in a successful deployment", async () => {
    const state = installApi();
    const { saveApplicationEnvAction } = await import("../app/actions");
    const { readPendingChanges } = await import("./pending-changes-server");
    expect(await saveApplicationEnvAction("app-1", "PORT=3000\nFIRST=changed\nSECOND=original")).toMatchObject({ ok: true });

    vi.setSystemTime(new Date("2026-01-02T00:00:02Z"));
    const failed: Deployment = {
      deploymentId: "failed", status: "queued", title: "Deploy changes",
      createdAt: "2026-01-02T00:00:01Z", startedAt: null,
    };
    state.app.deployments.push(failed);
    expect(await readPendingChanges("application", "app-1", state.app)).toMatchObject({ count: 1 });
    failed.status = "error";
    failed.startedAt = "2026-01-02T00:00:02Z";
    expect(await readPendingChanges("application", "app-1", state.app)).toMatchObject({ count: 1 });

    const deployment: Deployment = {
      deploymentId: "retry", status: "running", title: "Deploy changes",
      createdAt: "2026-01-02T00:00:03Z", startedAt: "2026-01-02T00:00:04Z",
    };
    state.app.deployments.push(deployment);
    vi.setSystemTime(new Date("2026-01-02T00:00:05Z"));
    expect(await saveApplicationEnvAction("app-1", "PORT=3000\nFIRST=changed\nSECOND=changed-later")).toMatchObject({ ok: true });
    expect(await readPendingChanges("application", "app-1", state.app)).toMatchObject({ count: 2 });
    vi.setSystemTime(new Date("2026-01-02T00:00:06Z"));
    deployment.status = "done";
    deployment.finishedAt = "2026-01-02T00:00:06Z";
    expect(await readPendingChanges("application", "app-1", state.app)).toMatchObject({ count: 1 });

    vi.setSystemTime(new Date("2026-01-02T00:00:09Z"));
    state.app.deployments.push({
      deploymentId: "final", status: "done", title: "Deploy latest changes",
      createdAt: "2026-01-02T00:00:07Z", startedAt: "2026-01-02T00:00:08Z",
      finishedAt: "2026-01-02T00:00:09Z",
    });
    expect(await readPendingChanges("application", "app-1", state.app)).toMatchObject({ count: 0 });
  });

  it("clears the PORT that a deployment adds just before it starts", async () => {
    const state = installApi("FIRST=original");
    state.app.domains.push({ domainId: "domain-1", host: "web.test", port: 3000 });
    const { deployOptionsAction } = await import("../app/deploy-actions");
    const { loadWorkspace } = await import("./dokploy");
    await loadWorkspace({ includeRuntime: false });

    vi.setSystemTime(new Date("2026-01-02T00:00:10Z"));
    expect(await deployOptionsAction("app-1", { kind: "redeploy" })).toEqual({ ok: true });
    expect(variableValues(state.queuedEnvironments[0])).toEqual({ FIRST: "original", PORT: "3000" });
    state.app.deployments.push({
      deploymentId: "next", status: "done", title: "Manual deployment",
      createdAt: "2026-01-02T00:00:11Z", startedAt: "2026-01-02T00:00:11Z", finishedAt: "2026-01-02T00:01:00Z",
    });
    vi.setSystemTime(new Date("2026-01-02T00:01:05Z"));
    const app = (await loadWorkspace({ includeRuntime: false })).services.find(({ id }) => id === "app-1");
    expect(app?.pendingChanges).toMatchObject({ count: 0 });
  });

  it("counts nothing as waiting that was saved a moment before the deployment, without a look in between", async () => {
    const state = installApi();
    const { applicationAction, createMount, loadWorkspace } = await import("./dokploy");
    const pending = async () => (await loadWorkspace({ includeRuntime: false })).services.find(({ id }) => id === "app-1")?.pendingChanges?.count;
    await pending();

    vi.setSystemTime(new Date("2026-01-02T00:00:10Z"));
    await createMount({ serviceType: "application", serviceId: "app-1", type: "volume", volumeName: "web-data", mountPath: "/data" });
    await applicationAction("app-1", "deploy");
    state.app.deployments.push({
      deploymentId: "next", status: "done", title: "Started by Friday",
      createdAt: "2026-01-02T00:00:11Z", startedAt: "2026-01-02T00:00:11Z", finishedAt: "2026-01-02T00:00:20Z",
    });
    vi.setSystemTime(new Date("2026-01-02T00:00:21Z"));
    expect(await pending()).toBe(0);
  });

  it("deploys also when the notes about saved changes can't be written", async () => {
    const state = installApi();
    const { applicationAction } = await import("./dokploy");
    vi.stubEnv("SWITCHYARD_PENDING_CHANGES_DIR", "/dev/null/nowhere");
    await applicationAction("app-1", "deploy");
    expect(state.queuedEnvironments).toHaveLength(1);
  });

  it.each([["done", 1], ["error", 0]])("shows no count for a new service until a deployment has succeeded (first deployment: %s)", async (status, count) => {
    const state = installApi();
    state.app.deployments = [];
    const { saveApplicationEnvAction } = await import("../app/actions");
    const { loadWorkspace } = await import("./dokploy");
    const pending = async () => (await loadWorkspace({ includeRuntime: false })).services.find(({ id }) => id === "app-1")?.pendingChanges?.count ?? 0;

    expect(await saveApplicationEnvAction("app-1", "PORT=3000\nFIRST=changed\nSECOND=original")).toMatchObject({ ok: true });
    expect(await pending()).toBe(0);
    state.app.deployments.push({
      deploymentId: "first", status: "running", title: "Manual deployment",
      createdAt: "2026-01-02T00:00:02Z", startedAt: "2026-01-02T00:00:02Z",
    });
    vi.setSystemTime(new Date("2026-01-02T00:00:03Z"));
    expect(await pending()).toBe(0);
    expect(await saveApplicationEnvAction("app-1", "PORT=3000\nFIRST=changed\nSECOND=during-the-build")).toMatchObject({ ok: true });
    expect(await pending()).toBe(0);
    vi.setSystemTime(new Date("2026-01-02T00:01:00Z"));
    state.app.deployments[0].status = status;
    expect(await pending()).toBe(count);

    state.app.deployments.push({
      deploymentId: "second", status: "done", title: "Manual deployment",
      createdAt: "2026-01-02T00:01:01Z", startedAt: "2026-01-02T00:01:01Z",
    });
    vi.setSystemTime(new Date("2026-01-02T00:02:00Z"));
    expect(await pending()).toBe(0);
    expect(await saveApplicationEnvAction("app-1", "PORT=3000\nFIRST=changed again\nSECOND=during-the-build")).toMatchObject({ ok: true });
    expect(await pending()).toBe(1);
  });

  it.each<[string, Deployment[]]>([
    ["only failed ones", Array.from({ length: 10 }, (_, second) => ({
      deploymentId: `failed-${second}`, status: "error", title: "Commit",
      createdAt: `2026-01-02T00:00:1${second}Z`, startedAt: `2026-01-02T00:00:1${second}Z`,
    }))],
    ["none", []],
  ])("keeps the count of a service that was deployed before when Dokploy's list has %s", async (_, deployments) => {
    const state = installApi();
    const { saveApplicationEnvAction } = await import("../app/actions");
    const { loadWorkspace } = await import("./dokploy");
    const pending = async () => (await loadWorkspace({ includeRuntime: false })).services.find(({ id }) => id === "app-1")?.pendingChanges?.count ?? 0;

    expect(await saveApplicationEnvAction("app-1", "PORT=3000\nFIRST=changed\nSECOND=original")).toMatchObject({ ok: true });
    expect(await pending()).toBe(1);
    state.app.deployments = deployments;
    vi.setSystemTime(new Date("2026-01-02T00:01:00Z"));
    expect(await pending()).toBe(1);
  });

  it.each<[string, (actions: typeof import("../app/actions")) => Promise<unknown>]>([
    ["a removed port", ({ deletePortAction }) => deletePortAction("port-1", "app-1")],
    ["an added file", ({ createMountAction }) => createMountAction({
      serviceType: "application", serviceId: "app-1", type: "file", mountPath: "/new", content: "new",
    })],
    ["a changed volume", ({ updateMountAction }) => updateMountAction("application", "app-1", "mount-1", { mountPath: "/moved" })],
    ["a removed volume", ({ removeMountAction }) => removeMountAction("application", "app-1", "mount-1")],
    ["a changed stack domain", ({ updateDomainAction }) => updateDomainAction("stack-domain", {
      host: "new.test", port: 80, https: false, certificateType: "none",
    })],
    ["a removed stack domain", ({ deleteDomainAction }) => deleteDomainAction("stack-domain")],
  ])("still counts %s when a deployment had started that the dashboard had not seen yet", async (_, edit) => {
    const state = installApi();
    state.tree[0].environments[0].compose.push({ composeId: "stack-1" });
    state.app.ports.push({ portId: "port-1", publishedPort: 8080, targetPort: 3000, protocol: "tcp", publishMode: "host" });
    state.app.mounts.push({ mountId: "mount-1", type: "volume", mountPath: "/data", volumeName: "data" });
    const { loadWorkspace } = await import("./dokploy");
    const pending = async () => (await loadWorkspace({ includeRuntime: false })).services.map(({ pendingChanges }) => pendingChanges?.count ?? 0);
    expect(await pending()).toEqual([0, 0, 0]);

    const deployment: Deployment = {
      deploymentId: "push", status: "running", title: "Commit",
      createdAt: "2026-01-02T00:00:01Z", startedAt: "2026-01-02T00:00:01Z",
    };
    state.app.deployments.push(deployment);
    state.stack.deployments.push(deployment);
    vi.setSystemTime(new Date("2026-01-02T00:00:16Z"));
    expect(await edit(await import("../app/actions"))).toEqual({ ok: true });
    expect(Math.max(...await pending())).toBe(1);
    deployment.status = "done";
    vi.setSystemTime(new Date("2026-01-02T00:01:00Z"));
    expect(Math.max(...await pending())).toBe(1);
  });

  it("requires an explicit deploy and resolves current reference values before queueing it without losing pending changes", async () => {
    const state = installApi("PORT=3000");
    const { saveApplicationEnvAction } = await import("../app/actions");
    const { deployOptionsAction } = await import("../app/deploy-actions");
    const { readPendingChanges } = await import("./pending-changes-server");
    const source = "PORT=3000\nDATABASE_URL=${{Postgres.DATABASE_URL}}\nMODE=production";

    expect(await saveApplicationEnvAction("app-1", source)).toMatchObject({ ok: true });
    expect(state.queuedEnvironments).toEqual([]);
    const pending = await readPendingChanges("application", "app-1", state.app);
    expect(pending.count).toBe(2);
    state.database.databasePassword = "rotated-test-password";
    vi.setSystemTime(new Date("2026-01-02T00:00:02Z"));

    expect(await deployOptionsAction("app-1", { kind: "redeploy" })).toEqual({ ok: true });
    expect(state.mutations().map((call) => call.path)).toEqual([
      "application.saveEnvironment", "application.saveEnvironment", "application.redeploy",
    ]);
    expect(state.queuedEnvironments).toHaveLength(1);
    expect(variableValues(state.queuedEnvironments[0]).DATABASE_URL)
      .toBe("postgresql://appuser:rotated-test-password@postgres-test:5432/appdb");
    expect(readReferenceEnvironment(state.queuedEnvironments[0])).toBe(source);
    expect(await readPendingChanges("application", "app-1", state.app)).toEqual(pending);
  });
});
