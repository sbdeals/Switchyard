import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "session" }) }) }));
vi.mock("./session", () => ({
  SESSION_COOKIE: "session", openSession: () => ({ dokployCookie: "test-user-session" }),
}));
vi.mock("./docker", () => ({ readImageExposedPorts: vi.fn(async () => []) }));

import { readImageExposedPorts } from "./docker";
import { managedAppPort, withManagedAppPort } from "./app-port-env";
import {
  applicationAction, createDomain, ensureAutoDomain, loadWorkspace, saveAppBuildType,
  saveApplicationEnvironment, updateApplication, updateDomain,
} from "./dokploy";
import { redactServiceForClient } from "./service-redaction";
import { quickDeployGithubAction, quickDeployImageAction, quickDeployRepoAction, saveApplicationEnvAction } from "../app/actions";

const host = "web.203.0.113.10.traefik.me";
type Domain = { domainId: string; host: string; port: number; applicationId?: string; https: boolean; certificateType: "none"; path: string };
let detail: {
  appName: string; sourceType: string; buildType: string; env: string; dockerImage: string;
  domains: Domain[]; buildArgs: string; buildSecrets: string; createEnvFile: boolean;
};
let owned: boolean;
let writes: { procedure: string; body: Record<string, unknown> }[];
const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("SWITCHYARD_HOST_IP", "203.0.113.10");
  vi.mocked(readImageExposedPorts).mockResolvedValue([]);
  detail = {
    appName: "web", sourceType: "git", buildType: "nixpacks", env: "OTHER=keep-me",
    dockerImage: "", domains: [], buildArgs: "BUILD_ARG=keep-me",
    buildSecrets: "BUILD_SECRET=keep-me", createEnvFile: true,
  };
  owned = true;
  writes = [];
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
    const procedure = new URL(url).pathname.replace("/api/", "");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (body) writes.push({ procedure, body });
    switch (procedure) {
      case "project.all": return Response.json(owned ? [{
        projectId: "project-1", environments: [{ environmentId: "environment-1", applications: [{ applicationId: "app-1" }] }],
      }] : []);
      case "application.create": return Response.json({ applicationId: "app-1" });
      case "application.one": return Response.json(detail);
      case "application.saveGitProvider": detail.sourceType = "git"; return Response.json({});
      case "application.saveGithubProvider": detail.sourceType = "github"; return Response.json({});
      case "application.saveDockerProvider":
        detail.sourceType = "docker"; detail.dockerImage = body.dockerImage; return Response.json({});
      case "application.saveBuildType": detail.buildType = body.buildType; return Response.json({});
      case "application.saveEnvironment": detail.env = body.env; return Response.json({});
      case "application.update": return Response.json({});
      case "application.deploy":
      case "application.redeploy": return Response.json({});
      case "domain.generateDomain": return Response.json(host);
      case "domain.create": detail.domains.push({ domainId: "domain-1", ...body }); return Response.json({});
      case "domain.one": return Response.json(detail.domains.find((d) => d.domainId === new URL(url).searchParams.get("domainId")) ?? {});
      case "domain.update": Object.assign(detail.domains.find((d) => d.domainId === body.domainId)!, body); return Response.json({});
      default: throw new Error(`Unexpected procedure: ${procedure}`);
    }
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const envWrites = () => writes.filter(({ procedure }) => procedure === "application.saveEnvironment");
const domains = () => writes.filter(({ procedure }) => procedure === "domain.create");
const domain = (port: number): Domain => ({ domainId: "domain-1", applicationId: "app-1", host, port, https: true, certificateType: "none", path: "/" });

describe("new domain port defaults", () => {
  it.each([
    ["drop", withManagedAppPort("TOKEN=do-not-leak", 3000), 3000],
    ["git", "TOKEN=do-not-leak\nPORT='5006'", 5006],
    ["git", "TOKEN=do-not-leak\nPORT=not-a-number", 3000],
    ["docker", "TOKEN=do-not-leak", 80],
  ])("prefills a %s app's resolved port without sending env to the client", async (source, env, port) => {
    detail.sourceType = String(source);
    detail.env = String(env);
    if (source === "docker") detail.dockerImage = "nginx";
    const { services } = await loadWorkspace({ includeRuntime: false });
    const app = redactServiceForClient(services[0]);
    expect(app).toMatchObject({ suggestedDomainPort: port, env: null });
    expect(JSON.stringify(app)).not.toContain("do-not-leak");
  });

  it("prefers the existing primary route when adding another URL", async () => {
    detail.env = "PORT=5006";
    detail.domains = [domain(8000)];
    const { services } = await loadWorkspace({ includeRuntime: false });
    expect(services[0]).toMatchObject({ suggestedDomainPort: 8000 });
  });

  it("keeps malformed existing route metadata from breaking the workspace", async () => {
    detail.env = "PORT=5006";
    detail.domains = [domain(0)];
    const { services } = await loadWorkspace({ includeRuntime: false });
    expect(services[0]).toMatchObject({ suggestedDomainPort: 5006 });
  });
});

describe("port preparation before the first deployment", () => {
  it.each(["git", "github"])("injects a visible PORT and creates the URL before a %s build", async (source) => {
    const result = source === "git"
      ? await quickDeployRepoAction("https://example.test/web.git", "main", "environment-1")
      : await quickDeployGithubAction({ githubId: "provider-1", owner: "owner", repository: "web", branch: "main", environmentId: "environment-1" });
    expect(result).toEqual({ ok: true, id: "app-1" });
    expect(managedAppPort(detail.env)).toBe(3000);
    expect(detail.env).toContain("OTHER=keep-me");
    expect(domains()[0].body.port).toBe(3000);
    const steps = writes.map(({ procedure }) => procedure);
    expect(steps.indexOf("application.saveEnvironment")).toBeLessThan(steps.indexOf("application.deploy"));
    expect(steps.indexOf("domain.create")).toBeLessThan(steps.indexOf("application.deploy"));
    expect(envWrites()).toHaveLength(1);
    expect(envWrites()[0].body).toMatchObject({ buildArgs: detail.buildArgs, buildSecrets: detail.buildSecrets, createEnvFile: true });
  });

  it("injects PORT even when automatic domains are disabled", async () => {
    vi.stubEnv("SWITCHYARD_HOST_IP", "");
    expect(await quickDeployRepoAction("https://example.test/web.git", "main", "environment-1")).toEqual({ ok: true, id: "app-1" });
    expect(managedAppPort(detail.env)).toBe(3000);
    expect(domains()).toHaveLength(0);
  });

  it("uses explicit user PORT for the route without rewriting it", async () => {
    detail.env = "# user choice\nexport PORT='5006'\nOTHER=keep-me";
    const original = detail.env;
    await quickDeployRepoAction("https://example.test/web.git", "main", "environment-1");
    expect(detail.env).toBe(original);
    expect(envWrites()).toHaveLength(0);
    expect(domains()[0].body.port).toBe(5006);
  });

  it("inspects a cold Docker image's EXPOSE and never injects PORT into it", async () => {
    vi.mocked(readImageExposedPorts).mockResolvedValue(["80/tcp"]);
    await quickDeployImageAction("traefik/whoami:latest", "web", "environment-1");
    expect(readImageExposedPorts).toHaveBeenCalledWith("traefik/whoami:latest");
    expect(domains()[0].body.port).toBe(80);
    expect(envWrites()).toHaveLength(0);
  });

  it("uses explicit image port without inspecting EXPOSE", async () => {
    await quickDeployImageAction("example/web", "web", "environment-1", "8080");
    expect(domains()[0].body.port).toBe(8080);
    expect(readImageExposedPorts).not.toHaveBeenCalled();
  });

  it("uses HTTP 80 for images without EXPOSE", async () => {
    await quickDeployImageAction("example/web", "web", "environment-1");
    expect(domains()[0].body.port).toBe(80);
    expect(envWrites()).toHaveLength(0);
  });

  it("does not inspect stale Docker source fields on a repo app", async () => {
    detail.dockerImage = "nginx:alpine";
    await ensureAutoDomain("app-1");
    expect(domains()[0].body.port).toBe(3000);
    expect(readImageExposedPorts).not.toHaveBeenCalled();
  });

  it("uses an existing route on later deploys and preserves build secrets", async () => {
    detail.domains = [domain(8000)];
    await applicationAction("app-1", "deploy");
    expect(managedAppPort(detail.env)).toBe(8000);
    expect(envWrites()[0].body).toMatchObject({ buildArgs: detail.buildArgs, buildSecrets: detail.buildSecrets, createEnvFile: true });
  });

  it("stops a deploy and redacts errors if managed PORT cannot be saved", async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init: RequestInit) => url.includes("application.saveEnvironment")
      ? Promise.resolve(new Response("BUILD_SECRET=do-not-leak", { status: 500 })) : base(url, init));
    await expect(applicationAction("app-1", "deploy")).rejects.toThrow("Could not save application variables.");
    expect(writes.some(({ procedure }) => procedure === "application.deploy")).toBe(false);
  });
});

describe("port synchronization on edits", () => {
  it.each(["nixpacks", "railpack", "dockerfile"] as const)("prepares PORT on a %s build settings update", async (buildType) => {
    detail.domains = [domain(8080)];
    await saveAppBuildType("app-1", { buildType });
    expect(managedAppPort(detail.env)).toBe(8080);
  });

  it("prepares PORT for application settings updates", async () => {
    await updateApplication("app-1", { name: "new-name" });
    expect(managedAppPort(detail.env)).toBe(3000);
  });

  it.each(["git", "drop"])("updates managed PORT on later domain creation and edits for %s uploads", async (sourceType) => {
    detail.sourceType = sourceType;
    detail.env = withManagedAppPort(detail.env, 3000);
    await createDomain("app-1", domain(8080));
    expect(managedAppPort(detail.env)).toBe(8080);
    await updateDomain("domain-1", { ...domain(8000), path: "/web" });
    expect(managedAppPort(detail.env)).toBe(8000);
    expect(detail.domains[0]).toMatchObject({ port: 8000, path: "/web", https: true });
    await applicationAction("app-1", "deploy");
    expect(managedAppPort(detail.env)).toBe(8000);
  });

  it.each(["PORT=5006", "PORT=", "PORT=invalid", "PORT=${{project.PORT}}"])("preserves user %s on domain edits", async (env) => {
    detail.env = env;
    detail.domains = [domain(3000)];
    await updateDomain("domain-1", domain(8080));
    expect(detail.env).toBe(env);
    expect(envWrites()).toHaveLength(0);
  });

  it("does not retarget the primary listener when adding or editing a secondary route", async () => {
    detail.env = withManagedAppPort("", 3000);
    detail.domains = [domain(3000)];
    await createDomain("app-1", { ...domain(9000), host: "metrics.example.test" });
    detail.domains[1].domainId = "domain-2";
    await updateDomain("domain-2", { ...domain(9090), host: "metrics.example.test" });
    expect(managedAppPort(detail.env)).toBe(3000);
    expect(envWrites()).toHaveLength(0);
    expect(detail.domains.map((item) => item.port)).toEqual([3000, 9090]);
  });

  it("keeps aliases on the managed listener while preserving their path and TLS", async () => {
    detail.env = withManagedAppPort("", 3000);
    detail.domains = [domain(3000), { ...domain(3000), domainId: "alias", host: "alias.example.test", https: false, path: "/alias" }];
    await updateDomain("domain-1", domain(8080));
    expect(managedAppPort(detail.env)).toBe(8080);
    expect(detail.domains[1]).toMatchObject({ port: 8080, https: false, path: "/alias", host: "alias.example.test" });
  });

  it.each(["domain.update", "application.saveEnvironment"])("can retry a partial %s failure without leaving aliases behind", async (procedure) => {
    detail.env = withManagedAppPort("", 3000);
    detail.domains = [domain(3000), { ...domain(3000), domainId: "alias", host: "alias.example.test" }];
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init: RequestInit) => {
      const body = init.body ? JSON.parse(String(init.body)) : {};
      return url.includes(procedure) && (procedure !== "domain.update" || body.domainId === "alias")
        ? Promise.resolve(new Response("Unavailable", { status: 503 })) : base(url, init);
    });
    await expect(updateDomain("domain-1", domain(8080))).rejects.toThrow();
    expect(managedAppPort(detail.env)).toBe(3000);
    fetchMock.mockImplementation(base);
    await updateDomain("domain-1", domain(8080));
    expect(detail.domains.map((item) => item.port)).toEqual([8080, 8080]);
    expect(managedAppPort(detail.env)).toBe(8080);
  });

  it("redacts secret fragments from a failed metadata read", async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init: RequestInit) => url.includes("application.one")
      ? Promise.resolve(new Response('invalid json SECRET=do-not-leak')) : base(url, init));
    await expect(applicationAction("app-1", "deploy")).rejects.toThrow("Could not load application port settings.");
    expect(writes).toHaveLength(0);
  });

  it("preserves a user's override even after it is changed back to the previous managed value", async () => {
    detail.env = withManagedAppPort("", 3000);
    detail.domains = [domain(3000)];
    const edited = detail.env.replace("PORT=3000", "PORT=5006");
    const saved = await saveApplicationEnvironment("app-1", edited);
    expect(saved).not.toContain("Switchyard-provided");
    await saveApplicationEnvironment("app-1", saved.replace("5006", "3000"));
    await updateDomain("domain-1", domain(8080));
    expect(detail.env).toContain("PORT=3000");
    expect(managedAppPort(detail.env)).toBeUndefined();
  });

  it("returns canonical saved env so an injected PORT appears immediately in Variables", async () => {
    detail.domains = [domain(8080)];
    const result = await saveApplicationEnvAction("app-1", "OTHER=updated");
    expect(result).toEqual({ ok: true, env: detail.env });
    expect(managedAppPort(detail.env)).toBe(8080);
  });

  it("does not read secrets or mutate an unowned application's domain", async () => {
    owned = false;
    detail.domains = [domain(3000)];
    await expect(updateDomain("domain-1", domain(8000))).rejects.toThrow("Service unavailable.");
    expect(fetchMock.mock.calls.some(([url]) => url.includes("application.one"))).toBe(false);
    expect(writes).toHaveLength(0);
  });

  it("checks ownership before an env save", async () => {
    owned = false;
    await expect(saveApplicationEnvironment("app-1", "TOKEN=private")).rejects.toThrow("Service unavailable.");
    expect(fetchMock.mock.calls).toHaveLength(1);
    expect(writes).toHaveLength(0);
  });
});
