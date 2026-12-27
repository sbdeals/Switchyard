import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeStates } from "./docker";

const mocks = vi.hoisted(() => ({ cookie: "alice", fetch: vi.fn(), runtime: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: mocks.cookie }) }) }));
vi.mock("./session", () => ({
  SESSION_COOKIE: "test-session",
  openSession: (dokployCookie: string) => ({ dokployCookie }),
}));
vi.mock("./docker", async (original) => ({
  ...await original<typeof import("./docker")>(),
  listRuntimeStates: mocks.runtime,
  listVolumeDiskUsage: async () => [],
}));

import { GET as buildLogs } from "../app/api/services/deployment-logs/route";
import { GET as httpLogs } from "../app/api/services/deployment-network-logs/route";
import { GET as currentSettings } from "../app/api/services/deployment-runtime-config/route";
import { GET as deployLogs } from "../app/api/services/deployment-runtime-logs/route";
import { loadWorkspace } from "./dokploy";
import { readProjectVolumeUsage } from "./volume-usage.server";

function tree(owner = "alice") {
  return [{
    projectId: `${owner}-project`, name: owner,
    environments: [{
      environmentId: `${owner}-environment`, name: "production",
      applications: [{ applicationId: `${owner}-app` }, { applicationId: `${owner}-other` }],
      compose: [{ composeId: `${owner}-compose` }],
      postgres: [{ postgresId: `${owner}-database` }],
    }],
  }];
}

function runtime(swarmReplicas?: RuntimeStates["swarmReplicas"], swarm = new Map<string, string[]>()) {
  mocks.runtime.mockResolvedValue({ compose: new Map(), stack: new Map(), swarm, swarmReplicas } satisfies RuntimeStates);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.cookie = "alice";
  runtime(new Map());
  mocks.fetch.mockImplementation(async (url: string, options: RequestInit) => {
    const owner = (options.headers as Record<string, string>).Cookie;
    if (url.endsWith("project.all")) return Response.json(tree(owner));
    const id = [...new URL(url).searchParams.values()][0];
    return Response.json({ name: id, serverId: null, appName: id, applicationStatus: "done" });
  });
  vi.stubGlobal("fetch", mocks.fetch);
});
afterEach(() => vi.unstubAllGlobals());

describe("scoped workspace status snapshots", () => {
  it("checks the current user's tree and fetches detail only for selected owned services of all kinds", async () => {
    const selected = ["alice-app", "alice-compose", "alice-database", "bob-app"];
    const first = await loadWorkspace({ includeRuntime: false, serviceIds: selected });
    expect(first.services.map((service) => service.id)).toEqual(["alice-app", "alice-compose", "alice-database"]);
    expect(mocks.fetch).toHaveBeenCalledTimes(4);
    expect(mocks.fetch.mock.calls.map(([url]) => url).some((url: string) => url.includes("bob-app") || url.includes("alice-other"))).toBe(false);

    mocks.cookie = "bob";
    const second = await loadWorkspace({ includeRuntime: false, serviceIds: selected });
    expect(second.services.map((service) => service.id)).toEqual(["bob-app"]);
    expect(mocks.fetch).toHaveBeenCalledTimes(6);
    expect(mocks.fetch.mock.calls[4][1].headers.Cookie).toBe("bob");
    expect(mocks.runtime).not.toHaveBeenCalled();
  });

  it("does not read detail or Docker for deleted, unowned, or empty selections", async () => {
    expect((await loadWorkspace({ serviceIds: ["deleted", "bob-app"] })).services).toEqual([]);
    expect((await loadWorkspace({ serviceIds: [] })).services).toEqual([]);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.runtime).not.toHaveBeenCalled();
  });

  it("preserves the full workspace inventory when no selection is supplied", async () => {
    expect((await loadWorkspace({ includeRuntime: false })).services).toHaveLength(4);
    expect(mocks.fetch).toHaveBeenCalledTimes(5);
  });

  it.each([
    ["github", "/github"], ["gitlab", "/gitlab"], ["bitbucket", "/bitbucket"], ["gitea", "/gitea"],
    ["azure-devops", "/azure"], ["git", "/git"], ["drop", "/upload"], ["docker", null], [null, null],
  ])("knows the folder that Dokploy builds an app from if its source is %s", async (sourceType, folder) => {
    // An app keeps the folders of the sources that it had before.
    mocks.fetch.mockImplementation(async (url: string) => Response.json(url.endsWith("project.all") ? tree() : {
      appName: "app", sourceType, buildPath: "/github", gitlabBuildPath: "/gitlab", bitbucketBuildPath: "/bitbucket",
      giteaBuildPath: "/gitea", azureDevopsBuildPath: "/azure", customGitBuildPath: "/git", dropBuildPath: "/upload",
    }));
    const { services } = await loadWorkspace({ includeRuntime: false, serviceIds: ["alice-app"] });
    expect(services[0]).toMatchObject({ kind: "application", buildPath: folder });
  });

  it("asks for the project tree once per page load, however many services there are", async () => {
    mocks.fetch.mockImplementation(async (url: string) => Response.json(
      url.endsWith("project.all") ? tree() : url.includes("mounts.listByServiceId") ? [] : { appName: "app" }));
    const { services } = await loadWorkspace();
    expect(await readProjectVolumeUsage(services)).toEqual({ "alice-project": 0 });
    const asked = mocks.fetch.mock.calls.map(([url]) => new URL(url).pathname.split("/").pop());
    expect(asked.filter((path) => path === "project.all")).toHaveLength(1);
    // Two apps, a stack and a database: details for each, then the volumes of each.
    expect(asked).toHaveLength(1 + 4 + 4);
  });

  it.each([
    ["build logs", buildLogs], ["deploy logs", deployLogs], ["HTTP logs", httpLogs], ["current settings", currentSettings],
  ])("refreshes the %s of a deployment without asking for the other services", async (_name, read) => {
    mocks.fetch.mockImplementation(async (url: string) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith("project.all")) return Response.json(tree());
      if (pathname.endsWith("readLogs")) return Response.json("Build finished");
      return Response.json({ appName: searchParams.get("applicationId"), deployments: [{ deploymentId: "build", status: "done" }] });
    });
    const refresh = (id: string) => read(new Request(`http://localhost/api?serviceId=${id}&deploymentId=build`));
    expect((await refresh("alice-app")).status).toBe(200);
    const asked = mocks.fetch.mock.calls.map(([url]) => new URL(url).pathname.split("/").pop());
    expect(asked.filter((path) => path !== "deployment.readLogs")).toEqual(["project.all", "application.one"]);
    expect((await refresh("bob-app")).status).toBe(403);
  });
});

describe("workspace runtime truth", () => {
  it("keeps a locally observed Swarm health check while the manager counts zero ready replicas", async () => {
    runtime(new Map([["alice-app", { running: 0, desired: 1, checking: true }]]), new Map([["alice-app", ["checking"]]]));
    const load = async () => (await loadWorkspace({ serviceIds: ["alice-app"] })).services[0].runtime;
    expect(await load()).toEqual({ health: "checking", running: 0, desired: 1, total: 1 });
    runtime(new Map([["alice-app", { running: 0, desired: 1, checking: true }]]));
    expect((await load())?.health).toBe("not-running");
  });

  it.each(["app", "database", "compose"])("keeps a stale positive %s summary unverified without current containers", async (kind) => {
    const id = "alice-" + kind;
    mocks.fetch.mockImplementation(async (url: string) => url.endsWith("project.all")
      ? Response.json(tree())
      : Response.json({ name: id, serverId: null, appName: id, composeType: "stack", applicationStatus: "done", composeStatus: "done" }));
    const counts = new Map([[id, { running: 1, desired: 1 }]]);
    const history = new Map([[id, ["exited", "dead"]]]);
    mocks.runtime.mockResolvedValue({
      compose: new Map([[id, ["running"]]]), stack: history, swarm: history,
      swarmReplicas: counts, stackReplicas: counts,
    } satisfies RuntimeStates);
    const [service] = (await loadWorkspace({ serviceIds: [id] })).services;
    expect(service.runtime).toBeUndefined();
    expect(service.runtimeObservedAt).toBeUndefined();
  });

  it("does not use an old successful deploy as runtime evidence after Docker disappears", async () => {
    runtime(undefined, new Map([["alice-app", ["running"]]]));
    const load = async () => (await loadWorkspace({ serviceIds: ["alice-app"] })).services[0];
    expect((await load()).runtime?.health).toBe("running");
    mocks.runtime.mockRejectedValueOnce(new Error("Docker unavailable"));
    const service = await load();
    expect(service.status).toBe("done");
    expect(service.runtime).toBeUndefined();
    expect(service.runtimeObservedAt).toBeUndefined();
  });

  it("leaves ambiguous local ownership unverified even for a live name", async () => {
    mocks.fetch.mockImplementation(async (url: string) => url.endsWith("project.all")
      ? Response.json(tree())
      : Response.json({ serverId: null, appName: "same", applicationStatus: "done" }));
    runtime(undefined, new Map([["same", ["running"]]]));
    const { services } = await loadWorkspace({ serviceIds: ["alice-app", "alice-other"] });
    expect(services.map((s) => s.runtime)).toEqual([undefined, undefined]);
  });

  it.each([
    ["shared", "shared", false], [undefined, "shared", false], ["changed", "unique", false], ["shared", "unique", true],
  ] as const)("checks compact inventory names during a partial poll (%s, %s)", async (listed, other, live) => {
    const inventory = [...tree(), ...tree("bob")];
    Object.assign(inventory[0].environments[0].applications[0], { appName: listed });
    Object.assign(inventory[1].environments[0].compose[0], { appName: other });
    mocks.fetch.mockImplementation(async (url: string) => url.endsWith("project.all")
      ? Response.json(inventory)
      : Response.json({ serverId: null, appName: "shared", applicationStatus: "done" }));
    runtime(undefined, new Map([["shared", ["running"]]]));
    const { services } = await loadWorkspace({ serviceIds: ["alice-app"], scope: { projectId: "alice-project" } });
    expect(services[0].runtime?.health).toBe(live ? "running" : undefined);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.fetch.mock.calls[1][0]).toContain("applicationId=alice-app");
  });

  it("observes an empty Compose project even if the last deployment finished", async () => {
    mocks.fetch.mockImplementation(async (url: string) => url.endsWith("project.all")
      ? Response.json(tree())
      : Response.json({ serverId: null, appName: "alice-compose", composeStatus: "done" }));
    const { services } = await loadWorkspace({ serviceIds: ["alice-compose"] });
    expect(services[0]).toMatchObject({ status: "done", runtime: { health: "not-running", running: 0, total: 0 } });
  });

  it("keeps unsupported Compose layouts unverified even when their names match a local project", async () => {
    mocks.fetch.mockImplementation(async (url: string) => url.endsWith("project.all")
      ? Response.json(tree())
      : Response.json({ serverId: null, appName: "alice-compose", composeType: "unknown", composeStatus: "done" }));
    mocks.runtime.mockResolvedValue({
      compose: new Map([["alice-compose", ["running"]]]), stack: new Map(), swarm: new Map(),
    } satisfies RuntimeStates);
    const { services } = await loadWorkspace({ serviceIds: ["alice-compose"] });
    expect(services[0].runtime).toBeUndefined();
  });

  it.each([
    { running: 2, desired: 3, health: "degraded" },
    { running: 3, desired: 3, health: "running" },
    { running: 0, desired: 0, health: "not-running" },
  ])("uses aggregated Swarm stack replicas for composeType=stack ($running/$desired)", async ({ running, desired, health }) => {
    mocks.fetch.mockImplementation(async (url: string) => url.endsWith("project.all")
      ? Response.json(tree())
      : Response.json({ name: "stack", serverId: null, appName: "alice-compose", composeType: "stack", composeStatus: "done" }));
    mocks.runtime.mockResolvedValue({
      compose: new Map(), stack: new Map([["alice-compose", ["exited", ...Array(running).fill("running")]]]),
      swarm: new Map(), swarmReplicas: new Map(),
      stackReplicas: new Map([["alice-compose", { running, desired }]]),
    } satisfies RuntimeStates);
    expect((await loadWorkspace({ serviceIds: ["alice-compose"] })).services[0].runtime)
      .toEqual({ health, running, total: desired, desired });
  });

  it("does not treat absent local stack containers as proof of a stopped cluster stack", async () => {
    mocks.fetch.mockImplementation(async (url: string) => url.endsWith("project.all")
      ? Response.json(tree())
      : Response.json({ name: "stack", serverId: null, appName: "alice-compose", composeType: "stack", composeStatus: "done" }));
    runtime(undefined);
    expect((await loadWorkspace({ serviceIds: ["alice-compose"] })).services[0].runtime).toBeUndefined();
  });

  it("uses manager replica counts instead of historical local task containers", async () => {
    runtime(new Map([["alice-app", { running: 0, desired: 0 }]]), new Map([["alice-app", ["running", "exited"]]]));
    expect((await loadWorkspace({ serviceIds: ["alice-app"] })).services[0].runtime)
      .toEqual({ health: "not-running", running: 0, total: 0, desired: 0 });
    runtime(new Map([["alice-app", { running: 1, desired: 1 }]]), new Map([["alice-app", ["running", "exited"]]]));
    expect((await loadWorkspace({ serviceIds: ["alice-app"] })).services[0].runtime)
      .toEqual({ health: "running", running: 1, total: 1, desired: 1 });
  });

  it("keeps unknown cluster runtime unavailable when only stopped local tasks exist", async () => {
    runtime(undefined, new Map([["alice-app", ["exited"]]]));
    expect((await loadWorkspace({ serviceIds: ["alice-app"] })).services[0].runtime).toBeUndefined();
    runtime(new Map([["alice-app", undefined]]));
    expect((await loadWorkspace({ serviceIds: ["alice-app"] })).services[0].runtime).toBeUndefined();
  });

  it("uses positive local evidence when manager summaries are unavailable", async () => {
    runtime(undefined, new Map([["alice-app", ["running", "exited"]]]));
    expect((await loadWorkspace({ serviceIds: ["alice-app"] })).services[0].runtime)
      .toEqual({ health: "running", running: 1, total: 1 });
  });

  it("does not count stale task containers for a service the manager confirms is absent", async () => {
    runtime(new Map(), new Map([["alice-app", ["running"]]]));
    expect((await loadWorkspace({ serviceIds: ["alice-app"] })).services[0].runtime)
      .toEqual({ health: "not-running", running: 0, total: 0 });
  });

  it.each(["app", "compose", "database"])("does not treat the local engine as runtime evidence for a remote %s", async (kind) => {
    mocks.fetch.mockImplementation(async (url: string) => url.endsWith("project.all")
      ? Response.json(tree())
      : Response.json({ name: "remote", appName: `alice-${kind}`, serverId: "external-server", applicationStatus: "done" }));
    expect((await loadWorkspace({ serviceIds: [`alice-${kind}`] })).services[0].runtime).toBeUndefined();
  });
});
