import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  appLifecycleAction,
  composeLifecycleAction,
  lifecycleAction,
  removeDestinationAction,
  removeEnvironmentAction,
  removeProjectAction,
  restartServiceAction,
} from "../app/actions";

const api = vi.hoisted(() => ({
  listProjects: vi.fn(),
  loadWorkspace: vi.fn(),
  listDestinations: vi.fn(),
  removeProject: vi.fn(),
  removeEnvironment: vi.fn(),
  applicationAction: vi.fn(),
  composeAction: vi.fn(),
  databaseAction: vi.fn(),
  removeDestination: vi.fn(),
  // Mirror lib/dokploy's ownership check against the mocked workspace so the
  // lookup ordering assertions below still apply (plain fn: survives resetAllMocks).
  requireServiceOwnership: async (type: string, id: string) => {
    const { services } = await api.loadWorkspace();
    const kind = type === "application" || type === "compose" ? type : "database";
    if (!services.some((service: { id: string; kind: string; engine?: string }) =>
      service.id === id && service.kind === kind && (kind !== "database" || service.engine === type)
    )) throw new Error("Service unavailable.");
  },
}));
const revalidatePath = vi.hoisted(() => vi.fn());

vi.mock("server-only", () => ({}));
vi.mock("@/lib/builder-auto", () => ({ autoDetectAppBuilder: vi.fn(), saveChosenAppBuilder: vi.fn() }));
vi.mock("@/lib/docker", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/docker")>()), listVolumeDiskUsage: vi.fn(async () => null) }));
vi.mock("@/lib/dokploy", () => api);
// Project deletion moved to the settings dialog's confirmed flow (#110); mirror
// its caller-scoped project.all ownership check against the mocked workspace.
vi.mock("@/lib/project-settings-server", () => ({
  getProjectSettings: vi.fn(),
  updateProjectSettings: vi.fn(),
  updateProjectEnvironment: vi.fn(),
  deleteProjectEnvironment: async (id: string, reviewed: string[]) => {
    const projects: { environments: { environmentId: string }[] }[] = await api.listProjects();
    if (!projects.some((project) => project.environments.some(({ environmentId }) => environmentId === id))) throw new Error("Environment not found in this workspace.");
    await api.removeEnvironment(id, reviewed);
  },
  deleteProjectSettings: async (id: string) => {
    const projects: { projectId: string }[] = await api.listProjects();
    if (!projects.some((project) => project.projectId === id)) throw new Error("Project not found or access denied.");
    await api.removeProject(id);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath }));
vi.mock("next/navigation", () => ({ unstable_rethrow: vi.fn() }));

beforeEach(() => {
  vi.resetAllMocks();
  api.listProjects.mockResolvedValue([{
    projectId: "project-owned",
    name: "My project",
    environments: [{ environmentId: "environment-owned", name: "Production" }],
  }]);
  api.loadWorkspace.mockResolvedValue({
    services: [
      { id: "app-owned", kind: "application" },
      { id: "compose-owned", kind: "compose" },
      ...(["postgres", "mysql", "mariadb", "mongo", "redis"] as const).map((engine) => ({
        id: `${engine}-owned`, kind: "database", engine,
      })),
    ],
  });
  api.listDestinations.mockResolvedValue([{ destinationId: "destination-owned" }]);
});

const deleteCases = [
  {
    name: "project", id: "project-owned",
    remove: (id: string) => removeProjectAction(id, "My project", id, true, "inventory"),
    mutation: api.removeProject, lookup: api.listProjects,
    args: ["project-owned"],
  },
  {
    name: "environment", id: "environment-owned", remove: (id: string) => removeEnvironmentAction(id, ["app-owned"]),
    mutation: api.removeEnvironment, lookup: api.listProjects,
    args: ["environment-owned", ["app-owned"]],
  },
  {
    name: "application", id: "app-owned", remove: (id: string) => appLifecycleAction(id, "remove"),
    mutation: api.applicationAction, lookup: api.loadWorkspace,
    args: ["app-owned", "remove"],
  },
  {
    name: "compose", id: "compose-owned", remove: (id: string) => composeLifecycleAction(id, "remove"),
    mutation: api.composeAction, lookup: api.loadWorkspace,
    args: ["compose-owned", "remove"],
  },
  ...(["postgres", "mysql", "mariadb", "mongo", "redis"] as const).map((engine) => ({
    name: engine, id: `${engine}-owned`,
    remove: (id: string) => lifecycleAction(engine, id, "remove"),
    mutation: api.databaseAction, lookup: api.loadWorkspace,
    args: [engine, `${engine}-owned`, "remove"],
  })),
  {
    name: "destination", id: "destination-owned", remove: removeDestinationAction,
    mutation: api.removeDestination, lookup: api.listDestinations,
    args: ["destination-owned"],
  },
];

describe.each(deleteCases)("$name deletion ownership", ({ id, remove, mutation, lookup, args }) => {
  it("deletes an owned resource after checking membership", async () => {
    await expect(remove(id)).resolves.toEqual({ ok: true });
    expect(mutation).toHaveBeenCalledExactlyOnceWith(...args);
    expect(lookup.mock.invocationCallOrder[0]).toBeLessThan(mutation.mock.invocationCallOrder[0]);
    expect(revalidatePath).toHaveBeenCalledExactlyOnceWith("/");
  });

  it("does not delete a resource outside the workspace", async () => {
    await expect(remove("unowned")).resolves.toMatchObject({ ok: false });
    expect(mutation).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("does not delete when the membership lookup fails", async () => {
    lookup.mockRejectedValueOnce(new Error("Workspace unavailable."));
    await expect(remove(id)).resolves.toMatchObject({ ok: false });
    expect(mutation).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe.each([
  ["application", "app-owned", api.applicationAction, ["app-owned"]],
  ["compose", "compose-owned", api.composeAction, ["compose-owned"]],
  ["mongo", "mongo-owned", api.databaseAction, ["mongo", "mongo-owned"]],
] as const)("restart of %s", (type, id, step, args) => {
  it("stops and starts it in one request", async () => {
    await expect(restartServiceAction(type, id)).resolves.toEqual({ ok: true });
    expect(step.mock.calls).toEqual([[...args, "stop"], [...args, "start"]]);
  });

  it("does not start it when it can't be stopped", async () => {
    step.mockRejectedValueOnce(new Error("Cannot stop"));
    await expect(restartServiceAction(type, id)).resolves.toEqual({ ok: false, error: "Cannot stop" });
    expect(step).toHaveBeenCalledTimes(1);
  });

  it("does not touch a service outside the workspace", async () => {
    await expect(restartServiceAction(type, "unowned")).resolves.toMatchObject({ ok: false });
    expect(step).not.toHaveBeenCalled();
  });
});

describe("service deletion scope", () => {
  it("rejects a different service kind", async () => {
    await expect(appLifecycleAction("compose-owned", "remove")).resolves.toMatchObject({ ok: false });
    await expect(composeLifecycleAction("app-owned", "remove")).resolves.toMatchObject({ ok: false });
    await expect(lifecycleAction("postgres", "app-owned", "remove")).resolves.toMatchObject({ ok: false });
    expect(api.applicationAction).not.toHaveBeenCalled();
    expect(api.composeAction).not.toHaveBeenCalled();
    expect(api.databaseAction).not.toHaveBeenCalled();
  });

  it("rejects a database ID for another engine", async () => {
    await expect(lifecycleAction("mysql", "postgres-owned", "remove")).resolves.toMatchObject({ ok: false });
    expect(api.databaseAction).not.toHaveBeenCalled();
  });

  it("rechecks the workspace on each delete", async () => {
    await appLifecycleAction("app-owned", "remove");
    api.loadWorkspace.mockResolvedValueOnce({ services: [] });
    await expect(appLifecycleAction("app-owned", "remove")).resolves.toMatchObject({ ok: false });
    expect(api.applicationAction).toHaveBeenCalledTimes(1);
    expect(api.loadWorkspace).toHaveBeenCalledTimes(2);
  });

  it.each(["deploy", "start", "stop"] as const)("preserves %s behavior", async (action) => {
    await expect(appLifecycleAction("app-owned", action)).resolves.toEqual({ ok: true });
    await expect(composeLifecycleAction("compose-owned", action)).resolves.toEqual({ ok: true });
    await expect(lifecycleAction("postgres", "postgres-owned", action)).resolves.toEqual({ ok: true });
    if (action === "deploy") {
      // Builder re-detection now requires ownership before probing a source.
      expect(api.loadWorkspace).toHaveBeenCalledOnce();
      expect(api.loadWorkspace.mock.invocationCallOrder[0]).toBeLessThan(api.applicationAction.mock.invocationCallOrder[0]);
    } else expect(api.loadWorkspace).not.toHaveBeenCalled();
    expect(api.applicationAction).toHaveBeenCalledWith("app-owned", action);
    expect(api.composeAction).toHaveBeenCalledWith("compose-owned", action);
    expect(api.databaseAction).toHaveBeenCalledWith("postgres", "postgres-owned", action);
  });
});
