import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadServiceEnvAction } from "../app/actions";
import { GET as readDiagnosis } from "../app/api/deployments/diagnosis/route";
import { GET as readBuildLog } from "../app/api/services/deployment-logs/route";
import { ENGINES, loadWorkspace, type MountServiceType } from "./dokploy";
import { storeReferenceEnvironment } from "./reference-environment";
import { redactServiceForClient } from "./service-redaction";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  openSession: vi.fn(),
  redirect: new Error("NEXT_REDIRECT"),
}));

vi.mock("server-only", () => ({}));
vi.mock("./docker", () => ({}));
vi.mock("./session", () => ({
  SESSION_COOKIE: "test-session",
  openSession: mocks.openSession,
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => ({ value: "sealed-test-session" }) }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: () => { throw mocks.redirect; },
  unstable_rethrow: (error: unknown) => {
    if (error === mocks.redirect) throw error;
  },
}));

const serviceTypes: MountServiceType[] = ["application", "compose", ...ENGINES];
const genericFailure = { ok: false, error: "Could not load environment variables." };

function projectsWith(type: MountServiceType, id: string) {
  return [{
    projectId: "owned-project",
    name: "Owned project",
    environments: [{
      environmentId: "owned-environment",
      name: "production",
      postgres: [],
      mysql: [],
      mariadb: [],
      mongo: [],
      redis: [],
      applications: [],
      compose: [],
      [type === "application" ? "applications" : type]: [{ [`${type}Id`]: id }],
    }],
  }];
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.openSession.mockReturnValue({ dokployCookie: "test-user-session" });
  vi.stubGlobal("fetch", mocks.fetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("loadServiceEnvAction", () => {
  it.each(serviceTypes)("does not fetch %s env when the account does not own it", async (type) => {
    mocks.fetch.mockResolvedValueOnce(Response.json(projectsWith(type, "owned-id")));

    expect(await loadServiceEnvAction(type, "other-account-id")).toEqual(genericFailure);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch.mock.calls[0][0]).toMatch(/\/api\/project\.all$/);
    expect(mocks.fetch.mock.calls[0][1].headers.Cookie).toBe("test-user-session");
  });

  it.each(serviceTypes)("loads owned %s env with the current user's session", async (type) => {
    const id = "owned/id?value=1";
    const env = "TOKEN=env-redaction-action-sentinel";
    mocks.fetch
      .mockResolvedValueOnce(Response.json(projectsWith(type, id)))
      .mockResolvedValueOnce(Response.json({ env }));

    expect(await loadServiceEnvAction(type, id)).toEqual({ ok: true, env });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.fetch.mock.calls[1][0]).toContain(
      `/api/${type}.one?${type}Id=${encodeURIComponent(id)}`,
    );
    expect(mocks.fetch.mock.calls[1][1].headers.Cookie).toBe("test-user-session");
  });

  it("does not accept an ID owned under another service kind", async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json(projectsWith("compose", "shared-id")));

    expect(await loadServiceEnvAction("application", "shared-id")).toEqual(genericFailure);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects service types supplied outside the runtime allowlist", async () => {
    expect(await loadServiceEnvAction("destination" as MountServiceType, "id")).toEqual(genericFailure);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it.each([null, undefined, ""])("normalizes empty env (%s) to an editable string", async (env) => {
    mocks.fetch
      .mockResolvedValueOnce(Response.json(projectsWith("application", "owned-id")))
      .mockResolvedValueOnce(Response.json({ env }));

    expect(await loadServiceEnvAction("application", "owned-id")).toEqual({ ok: true, env: "" });
  });

  it("does not expose backend error details", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response("private backend detail", { status: 500 }));

    expect(await loadServiceEnvAction("application", "id")).toEqual(genericFailure);
  });

  it("preserves a login redirect for an invalid session", async () => {
    mocks.openSession.mockReturnValue(null);

    await expect(loadServiceEnvAction("application", "id")).rejects.toBe(mocks.redirect);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("preserves a login redirect when Dokploy rejects the session", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));

    await expect(loadServiceEnvAction("application", "id")).rejects.toBe(mocks.redirect);
  });
});

describe("workspace project page data", () => {
  it("keeps only project and environment identifiers and names, excluding shared values", async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json([{
      projectId: "owned-project",
      name: "Owned project",
      env: "PROJECT_TOKEN=project-page-data-sentinel",
      environments: [{
        environmentId: "owned-environment",
        name: "production",
        env: "ENV_TOKEN=environment-page-data-sentinel",
      }],
    }]));

    const { projects, services } = await loadWorkspace();

    expect(projects).toEqual([{
      projectId: "owned-project",
      name: "Owned project",
      environments: [{ environmentId: "owned-environment", name: "production" }],
    }]);
    expect(JSON.stringify(projects)).not.toContain("sentinel");
    expect(services).toEqual([]);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("values filled in for references to other services", () => {
  it.each(["application", "compose"] as const)("are hidden in the build log and stay on the server (%s)", async (type) => {
    const source = "DB_PASSWORD=${{Postgres.POSTGRES_PASSWORD}}";
    const env = storeReferenceEnvironment(source, "DB_PASSWORD=filled-in-sentinel");
    mocks.fetch.mockImplementation(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === "/api/project.all") return Response.json(projectsWith(type, "owned-id"));
      if (path === `/api/${type}.one`) return Response.json({ env, deployments: [{ deploymentId: "build", status: "done" }] });
      if (path === "/api/deployment.readLogs") return Response.json("Connecting with filled-in-sentinel\nBuild finished");
      throw new Error(`Unexpected request: ${path}`);
    });

    const response = await readBuildLog(new Request("http://localhost/api/services/deployment-logs?serviceId=owned-id&deploymentId=build"));
    expect(await response.json()).toEqual({ logs: "Connecting with ***\nBuild finished", status: "done" });

    const { services } = await loadWorkspace({ includeRuntime: false });
    expect(services[0].env).toBe(source);
    expect(JSON.stringify([services, services.map(redactServiceForClient)])).not.toContain("sentinel");
  });

  it.each(["application", "compose"] as const)("are hidden on the card that explains a failed deployment (%s)", async (type) => {
    const env = storeReferenceEnvironment("DB_PASSWORD=${{Postgres.POSTGRES_PASSWORD}}", "DB_PASSWORD=filled-in-sentinel");
    let projects = projectsWith(type, "owned-id");
    mocks.fetch.mockImplementation(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === "/api/deployment.allCentralized") return Response.json([{ deploymentId: "build", status: "error", [`${type}Id`]: "owned-id" }]);
      if (path === "/api/project.all") return Response.json(projects);
      if (path === `/api/${type}.one`) return Response.json({ env });
      if (path === "/api/deployment.readLogs") return Response.json("Connecting with filled-in-sentinel\nnpm error code ERESOLVE");
      throw new Error(`Unexpected request: ${path}`);
    });
    const read = () => readDiagnosis(new Request("http://localhost/api/deployments/diagnosis?deploymentId=build"));

    expect((await (await read()).json()).diagnosis).toMatchObject({
      ruleId: "dependency-conflict", excerpt: "Connecting with ***\nnpm error code ERESOLVE",
    });
    projects = projectsWith(type, "another-id");
    expect((await read()).status).toBe(404);
  });
});
