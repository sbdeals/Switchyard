import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({ after: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "session" }) }) }));
vi.mock("./session", () => ({
  SESSION_COOKIE: "session", openSession: () => ({ dokployCookie: "test-user-session" }),
}));
vi.mock("@/lib/session", () => ({
  SESSION_COOKIE: "session", openSession: () => ({ dokployCookie: "workspace-session" }),
}));
vi.mock("./docker", () => ({
  readImageExposedPorts: vi.fn(async () => []), readLocalImagePorts: vi.fn(async () => null), findPortOwner: vi.fn(async () => null),
  scaleService: vi.fn(async () => {}),
  listRuntimeStates: vi.fn(async () => ({ compose: new Map(), swarm: new Map() })),
}));
vi.mock("./storage", () => ({ giveStorage: vi.fn(async () => "nothing") }));

import { after } from "next/server";
import { findPortOwner, readImageExposedPorts, readLocalImagePorts, scaleService } from "./docker";
import { managedAppPort, withManagedAppPort } from "./app-port-env";
import {
  applicationAction, applyDeployOptions, createDomain, createPort, deleteDomain, deletePort, ensureAutoDomain, loadWorkspace, saveAppBuildType,
  moveAppPort, saveApplicationEnvironment, updateApplication, updateDomain, getApplicationSource, setAppDockerSource,
} from "./dokploy";
import { redactServiceForClient } from "./service-redaction";
import { giveStorage } from "./storage";
import { deployOptionsAction } from "../app/deploy-actions";
import { quickDeployGithubAction, quickDeployImageAction, quickDeployRepoAction, saveApplicationEnvAction } from "../app/actions";

const host = "web-abcdef.203.0.113.10.traefik.me";
type Domain = { domainId: string; host: string; port: number; applicationId?: string; uniqueConfigKey?: number; enabled?: boolean; https: boolean; certificateType: "none"; path: string };
let detail: {
  appName: string; sourceType: string; buildType: string; env: string; dockerImage: string;
  registryUrl?: string; username?: string; serverId?: string; replicas?: number;
  domains: Domain[]; buildArgs: string; buildSecrets: string; createEnvFile: boolean;
  applicationStatus?: string; deployments?: { deploymentId: string; status: string }[];
  ports?: { portId: string; publishedPort: number; publishMode: string }[];
  updateConfigSwarm?: Record<string, unknown> | null;
  rollbackConfigSwarm?: Record<string, unknown> | null;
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
      case "application.update":
        for (const rule of ["updateConfigSwarm", "rollbackConfigSwarm"] as const) if (rule in body) detail[rule] = body[rule];
        return Response.json({});
      case "port.create": detail.ports = [...(detail.ports ?? []), { portId: "port-new", ...body }]; return Response.json({});
      case "port.delete": detail.ports = detail.ports?.filter((port) => port.portId !== body.portId); return Response.json({});
      case "application.start": case "application.stop":
      case "application.deploy":
      case "application.redeploy": return Response.json({});
      case "domain.generateDomain": return Response.json(host);
      case "domain.create": detail.domains.push({ domainId: "domain-1", ...body }); return Response.json({});
      case "domain.one": return Response.json(detail.domains.find((d) => d.domainId === new URL(url).searchParams.get("domainId")) ?? {});
      case "domain.update": Object.assign(detail.domains.find((d) => d.domainId === body.domainId)!, body); return Response.json({});
      case "domain.delete": detail.domains = detail.domains.filter((item) => item.domainId !== body.domainId); return Response.json({});
      default: throw new Error(`Unexpected procedure: ${procedure}`);
    }
  });
  vi.stubGlobal("fetch", fetchMock);
  // The workspace and Agent suites both write metadata for app-1 in parallel.
  const pendingDir = mkdtempSync(join(tmpdir(), "app-port-"));
  vi.stubEnv("SWITCHYARD_PENDING_CHANGES_DIR", pendingDir);
  return () => rmSync(pendingDir, { recursive: true, force: true });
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

  it.each([
    ["without a link", {}, 5678],
    ["with a link", { domains: [domain(8000)] }, 8000],
    ["with a PORT", { env: "PORT=5006" }, 5006],
    ["on another server", { serverId: "server-1" }, 80],
  ])("goes by a pulled image's own port for an app %s", async (_, settings, port) => {
    // With Docker Desktop, an app gets its first link from this form.
    Object.assign(detail, { sourceType: "docker", dockerImage: "n8nio/n8n" }, settings);
    vi.mocked(readLocalImagePorts).mockImplementation(async (image) => image === "n8nio/n8n" ? ["5678/tcp"] : null);
    const { services } = await loadWorkspace();
    expect(services[0]).toMatchObject({ suggestedDomainPort: port });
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
    vi.mocked(giveStorage).mockImplementationOnce(async () => { writes.push({ procedure: "storage", body: {} }); return "saved"; });
    await quickDeployImageAction("traefik/whoami:latest", "web", "environment-1");
    // It has its storage before it starts for the first time.
    expect(writes.map(({ procedure }) => procedure).slice(-2)).toEqual(["storage", "application.deploy"]);
    expect(readImageExposedPorts).toHaveBeenCalledWith("traefik/whoami:latest", true);
    expect(domains()[0].body.port).toBe(80);
    expect(envWrites()).toHaveLength(0);
  });

  it("makes nothing at all of something that can't be the name of an image", async () => {
    expect(await quickDeployImageAction("My Bakery", undefined, "environment-1")).toMatchObject({ ok: false, error: expect.stringContaining("can't be the name of an image") });
    expect(writes).toEqual([]);
  });

  it("uses explicit image port without inspecting EXPOSE", async () => {
    await quickDeployImageAction("example/web", "web", "environment-1", "8080");
    expect(domains()[0].body.port).toBe(8080);
    expect(readImageExposedPorts).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
  });

  describe("when the registry doesn't tell the image's port", () => {
    const domainUpdates = () => writes.filter(({ procedure }) => procedure === "domain.update").map(({ body }) => body);
    const afterResponse = () => (vi.mocked(after).mock.calls[0][0] as () => Promise<void>)();

    beforeEach(async () => {
      vi.useFakeTimers();
      vi.mocked(readLocalImagePorts).mockResolvedValue(null);
      await quickDeployImageAction("quay.io/example/web", "web", "environment-1");
      expect(domains()[0].body.port).toBe(80);
    });
    afterEach(() => vi.useRealTimers());

    it("corrects the guess as soon as the image has been pulled", async () => {
      const done = afterResponse();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(domainUpdates()).toEqual([]);
      vi.mocked(readLocalImagePorts).mockResolvedValue(["9090/tcp", "8080/tcp"]);
      await vi.advanceTimersByTimeAsync(5000);
      await done;
      expect(readLocalImagePorts).toHaveBeenLastCalledWith("quay.io/example/web");
      expect(domainUpdates()).toEqual([{ domainId: "domain-1", host, port: 8080 }]);
    });

    it.each([[["80/tcp"]], [[]]])("leaves the URL alone when the guess was right (%j)", async (ports) => {
      vi.mocked(readLocalImagePorts).mockResolvedValue(ports);
      await afterResponse();
      expect(domainUpdates()).toEqual([]);
    });

    it.each([true, false])("keeps a port that somebody has set meanwhile (Dokploy answers: %s)", async (answers) => {
      const answer = fetchMock.getMockImplementation()!;
      if (!answers) fetchMock.mockImplementation(async () => new Response("Bad Gateway", { status: 502 }));
      const done = afterResponse();
      await vi.advanceTimersByTimeAsync(1000);
      fetchMock.mockImplementation(answer);
      detail.domains[0].port = 3000;
      vi.mocked(readLocalImagePorts).mockResolvedValue(["8080/tcp"]);
      await vi.advanceTimersByTimeAsync(5000);
      await done;
      expect(domainUpdates()).toEqual([]);
    });

    it.each([
      ["the image's name has been corrected", { dockerImage: "quay.io/example/right" }, [8080]],
      ["PORT has been set", { env: "PORT=3000" }, [3000]],
      ["the app comes from Git", { sourceType: "git" }, []],
    ])("goes by the app's newest settings when %s meanwhile", async (_, change, ports) => {
      const done = afterResponse();
      await vi.advanceTimersByTimeAsync(5000);
      Object.assign(detail, change);
      vi.mocked(readLocalImagePorts).mockImplementation(async (image) => image === detail.dockerImage ? ["8080/tcp"] : null);
      await vi.advanceTimersByTimeAsync(5000);
      await done;
      expect(domainUpdates().map(({ port }) => port)).toEqual(ports);
    });

    it.each([[14, [8080]], [16, []]])("an image that arrives after %i minutes changes the port to %j", async (minutes, ports) => {
      const done = afterResponse();
      await vi.advanceTimersByTimeAsync(minutes * 60_000);
      vi.mocked(readLocalImagePorts).mockResolvedValue(["8080/tcp"]);
      await vi.advanceTimersByTimeAsync(5000);
      await done;
      expect(domainUpdates().map(({ port }) => port)).toEqual(ports);
    });

    it.each([0, 5])("goes on when Dokploy doesn't answer for a moment, %i seconds after the deploy", async (seconds) => {
      const answer = fetchMock.getMockImplementation()!;
      const busy = async () => new Response("Bad Gateway", { status: 502 });
      if (!seconds) fetchMock.mockImplementation(busy);
      const done = afterResponse();
      await vi.advanceTimersByTimeAsync(5000);
      fetchMock.mockImplementation(busy);
      await vi.advanceTimersByTimeAsync(10_000);
      fetchMock.mockImplementation(answer);
      vi.mocked(readLocalImagePorts).mockResolvedValue(["8080/tcp"]);
      await vi.advanceTimersByTimeAsync(5000);
      await done;
      expect(domainUpdates()).toEqual([{ domainId: "domain-1", host, port: 8080 }]);
    });

    it("corrects every link that has the guess, also one added meanwhile", async () => {
      const done = afterResponse();
      await vi.advanceTimersByTimeAsync(5000);
      const own = { domainId: "domain-2", host: "www.example.test" };
      detail.domains.push({ ...domain(80), ...own }, { ...domain(3000), domainId: "domain-3" }, { ...domain(80), domainId: "domain-4", enabled: false });
      vi.mocked(readLocalImagePorts).mockResolvedValue(["8080/tcp"]);
      await vi.advanceTimersByTimeAsync(5000);
      await done;
      expect(domainUpdates()).toEqual([{ domainId: "domain-1", host, port: 8080 }, { ...own, port: 8080 }]);
    });

    it("corrects a link that has replaced the first one", async () => {
      const done = afterResponse();
      await vi.advanceTimersByTimeAsync(5000);
      detail.domains = [{ ...domain(80), domainId: "domain-2" }];
      vi.mocked(readLocalImagePorts).mockResolvedValue(["8080/tcp"]);
      await vi.advanceTimersByTimeAsync(5000);
      await done;
      expect(domainUpdates()).toEqual([{ domainId: "domain-2", host, port: 8080 }]);
    });

    it("ends when the app has been deleted", async () => {
      const done = afterResponse();
      await vi.advanceTimersByTimeAsync(5000);
      owned = false;
      await vi.advanceTimersByTimeAsync(5000);
      await done;
      const requests = fetchMock.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchMock.mock.calls.length).toBe(requests);
    });

    it("doesn't wait for an image on another server", async () => {
      detail.serverId = "server-1";
      await afterResponse();
      expect(readLocalImagePorts).not.toHaveBeenCalled();
    });
  });

  it("uses a configured image PORT without contacting the registry", async () => {
    detail.env = "PORT=8088";
    await quickDeployImageAction("internal/web", "web", "environment-1");
    expect(domains()[0].body.port).toBe(8088);
    expect(readImageExposedPorts).not.toHaveBeenCalled();
  });

  it.each([{ registryUrl: "https://registry.example.test" }, { username: "private-user" }])(
    "restricts inspection to the daemon for separately configured image credentials", async (settings) => {
      Object.assign(detail, { sourceType: "docker", dockerImage: "internal/web" }, settings);
      await ensureAutoDomain("app-1");
      expect(readImageExposedPorts).toHaveBeenCalledWith("internal/web", false);
    },
  );

  it("uses an existing custom listener when generating the first auto-domain", async () => {
    detail.domains = [{ ...domain(8000), host: "web.example.test" }];
    await ensureAutoDomain("app-1");
    expect(domains()[0].body.port).toBe(8000);
    expect(managedAppPort(detail.env)).toBe(8000);
  });

  it("uses the active route while respecting a disabled auto-domain", async () => {
    detail.domains = [{ ...domain(9000), enabled: false }, { ...domain(8080), domainId: "active", host: "web.example.test" }];
    await ensureAutoDomain("app-1");
    expect(domains()).toHaveLength(0);
    expect(managedAppPort(detail.env)).toBe(8080);
    detail.domains[0].port = 8080;
    await updateDomain("active", { ...domain(9090), host: "web.example.test" });
    expect(detail.domains[0].port).toBe(8080);
    expect(managedAppPort(detail.env)).toBe(9090);
  });

  it("prepares CLI uploads even if build metadata is null", async () => {
    Object.assign(detail, { sourceType: "drop", buildType: null });
    await applicationAction("app-1", "deploy");
    expect(managedAppPort(detail.env)).toBe(3000);
  });

  it("ignores a malformed stored port when deploying", async () => {
    detail.domains = [domain(0), { ...domain(8080), host: "web.example.test" }];
    await applicationAction("app-1", "deploy");
    expect(managedAppPort(detail.env)).toBe(8080);
  });

  it.each(["env", "buildSecrets", "buildArgs", "createEnvFile"] as const)(
    "fails before a replacement write when application.one omits %s", async (field) => {
      Reflect.deleteProperty(detail, field);
      await expect(applicationAction("app-1", "deploy")).rejects.toThrow("Could not load application port settings.");
      expect(writes).toHaveLength(0);
    },
  );

  it.each([true, false])("only removes a former repo's PORT on an image switch if it is managed (%s)", async (managed) => {
    detail.env = managed ? withManagedAppPort("KEEP=1\r\n", 8080) : "PORT=8080\r\nKEEP=1";
    await setAppDockerSource("app-1", "example/image", undefined, await getApplicationSource("app-1"));
    expect(detail.env).toBe(managed ? "KEEP=1\r\n" : "PORT=8080\r\nKEEP=1");
    await applicationAction("app-1", "deploy");
    expect(envWrites()).toHaveLength(managed ? 1 : 0);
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

  it.each([401, 403])("keeps deployment permissions independent from an automatic env write denied with %i", async (status) => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init: RequestInit) => url.includes("application.saveEnvironment")
      ? Promise.resolve(new Response("Denied", { status })) : base(url, init));
    await applicationAction("app-1", "deploy");
    expect(detail.env).toBe("OTHER=keep-me");
    expect(writes.filter((w) => w.procedure === "application.deploy")).toHaveLength(1);
    await expect(saveApplicationEnvironment("app-1", "TOKEN=rotated")).rejects.toThrow();
    expect(detail.env).toBe("OTHER=keep-me");
  });
});

describe("apps that have been deployed before", () => {
  const deployment = (status: string) => ({ deploymentId: `deployment-${status}`, status });
  const deployed = { applicationStatus: "done", deployments: [deployment("done")] };

  it.each([
    ["runs", deployed],
    ["was uploaded", { ...deployed, sourceType: "drop" }],
    ["has been stopped", { ...deployed, applicationStatus: "idle" }],
    ["failed to deploy the last time", { applicationStatus: "error", deployments: [deployment("error"), deployment("done")] }],
    ["is being deployed for the first time", { applicationStatus: "running", deployments: [deployment("running")] }],
    ["has no deployment list any more", { applicationStatus: "done", deployments: [] }],
    ["has a disabled URL", { ...deployed, domains: [{ ...domain(8080), enabled: false }] }],
  ])("keeps the variables of an app without a URL that %s", async (_, state) => {
    Object.assign(detail, state);
    await applicationAction("app-1", "deploy");
    await updateApplication("app-1", { name: "new-name" });
    await saveAppBuildType("app-1", { buildType: "railpack" });
    expect(envWrites()).toHaveLength(0);
    await expect(saveApplicationEnvironment("app-1", "OTHER=changed")).resolves.toBe("OTHER=changed");
    expect(detail.env).toBe("OTHER=changed");
  });

  it.each(["git", "drop"])("gives a %s app its PORT with its first URL, and keeps it when the URL is removed", async (sourceType) => {
    Object.assign(detail, deployed, { sourceType });
    await createDomain("app-1", domain(8080));
    expect(detail.env).toBe(withManagedAppPort("OTHER=keep-me", 8080));
    await deleteDomain("domain-1", "app-1");
    await applicationAction("app-1", "deploy");
    expect(detail.env).toBe(withManagedAppPort("OTHER=keep-me", 8080));
  });

  it("gives an app its PORT before an automatic URL", async () => {
    Object.assign(detail, deployed);
    await ensureAutoDomain("app-1");
    expect(detail.env).toBe(withManagedAppPort("OTHER=keep-me", 3000));
    expect(domains()[0].body).toMatchObject({ port: 3000 });
  });

  it("gives an app its PORT with the next deploy when the URL was added in Dokploy", async () => {
    Object.assign(detail, deployed, { domains: [domain(8080)] });
    await applicationAction("app-1", "deploy");
    expect(managedAppPort(detail.env)).toBe(8080);
  });

  it("keeps the PORT of an app whose first deploy failed", async () => {
    await quickDeployRepoAction("https://example.test/web.git", "main", "environment-1");
    const { env } = detail;
    expect(managedAppPort(env)).toBe(3000);
    Object.assign(detail, { applicationStatus: "error", deployments: [deployment("error")] });
    await applicationAction("app-1", "deploy");
    expect(detail.env).toBe(env);
  });

  it.each([3000, 8080])("keeps an app without a URL on its PORT %i when somebody replaces its variables", async (port) => {
    Object.assign(detail, deployed, { env: withManagedAppPort("OTHER=keep-me", port) });
    const replaced = withManagedAppPort("OTHER=changed\nNEW=1", port);
    await expect(saveApplicationEnvironment("app-1", "OTHER=changed\nNEW=1")).resolves.toBe(replaced);
    await applicationAction("app-1", "deploy");
    expect(detail.env).toBe(replaced);
  });

  it("lets somebody replace or delete a PORT of their own", async () => {
    Object.assign(detail, deployed, { env: withManagedAppPort("", 3000) });
    await expect(saveApplicationEnvironment("app-1", "PORT=5006")).resolves.toBe("PORT=5006");
    await expect(saveApplicationEnvironment("app-1", "OTHER=changed")).resolves.toBe("OTHER=changed");
    await applicationAction("app-1", "deploy");
    expect(detail.env).toBe("OTHER=changed");
  });

  it("leaves a PORT to somebody who has edited it", async () => {
    Object.assign(detail, deployed, { env: withManagedAppPort("", 3000) });
    const saved = await saveApplicationEnvironment("app-1", detail.env.replace("PORT=3000", "PORT=5006"));
    await saveApplicationEnvironment("app-1", saved.replace("5006", "3000"));
    expect(managedAppPort(detail.env)).toBeUndefined();
    expect(detail.env.trim()).toBe("PORT=3000");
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

  it("lets an alias move to an independent listener even when the backend reorders custom domains", async () => {
    detail.env = withManagedAppPort("", 3000);
    detail.domains = [
      { ...domain(3000), domainId: "alias", uniqueConfigKey: 20, host: "metrics.example.test" },
      { ...domain(3000), uniqueConfigKey: 10, host: "public.example.test" },
    ];
    await updateDomain("alias", { ...domain(9090), host: "metrics.example.test" });
    expect(detail.domains.map((d) => d.port)).toEqual([9090, 3000]);
    expect(managedAppPort(detail.env)).toBe(3000);
    await applicationAction("app-1", "deploy");
    expect(envWrites()).toHaveLength(0);
  });

  it("sends only the current host and corrected port when applying a live hint", async () => {
    detail.domains = [{ ...domain(3000), path: "/updated" }];
    await updateDomain("domain-1", { applicationId: "app-1", expectedPort: 3000, port: 8080 });
    expect(writes.find((w) => w.procedure === "domain.update")?.body).toEqual({ domainId: "domain-1", host, port: 8080 });
    expect(detail.domains[0]).toMatchObject({ path: "/updated", https: true });
    await expect(updateDomain("domain-1", { applicationId: "app-1", expectedPort: 3000, port: 8081 })).rejects.toThrow("port has changed");
    await expect(updateDomain("domain-1", { applicationId: "other", expectedPort: 8080, port: 8081 })).rejects.toThrow("Domain unavailable");
    detail.domains[0].enabled = false;
    await expect(updateDomain("domain-1", { applicationId: "app-1", expectedPort: 8080, port: 8081 })).rejects.toThrow("port has changed");
    expect(detail.domains[0].port).toBe(8080);
  });

  it("retries a partial create without duplicating its URL", async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init: RequestInit) => url.includes("application.saveEnvironment")
      ? Promise.resolve(new Response("Unavailable", { status: 503 })) : base(url, init));
    await expect(createDomain("app-1", domain(8080))).rejects.toThrow(`The app has the address ${host} now, but couldn't be told its port.`);
    fetchMock.mockImplementation(base);
    await createDomain("app-1", domain(8080));
    expect(domains()).toHaveLength(1);
    expect(managedAppPort(detail.env)).toBe(8080);
  });

  it("synchronizes the surviving URL after deletion, including a retry after the delete already completed", async () => {
    detail.env = withManagedAppPort("", 3000);
    detail.domains = [domain(3000), { ...domain(8080), host: "remaining.example.test", domainId: "remaining" }];
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init: RequestInit) => url.includes("application.saveEnvironment")
      ? Promise.resolve(new Response("Unavailable", { status: 503 })) : base(url, init));
    await expect(deleteDomain("domain-1", "app-1")).rejects.toThrow("Could not save application variables.");
    fetchMock.mockImplementation(base);
    await deleteDomain("domain-1", "app-1");
    expect(managedAppPort(detail.env)).toBe(8080);
    expect(writes.filter((w) => w.procedure === "domain.delete")).toHaveLength(1);
    await deleteDomain("remaining", "app-1");
    expect(managedAppPort(detail.env)).toBe(8080);
  });

  it("preserves a concurrent credential rotation during a domain edit", async () => {
    detail.domains = [domain(3000)];
    detail.env = withManagedAppPort("TOKEN=old", 3000);
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      const response = await base(url, init);
      if (url.includes("domain.update")) {
        detail.env = "TOKEN=rotated\nPORT=8000";
        detail.buildSecrets = "BUILD_SECRET=rotated";
      }
      return response;
    });
    await updateDomain("domain-1", domain(8080));
    expect(detail.env).toBe("TOKEN=rotated\nPORT=8000");
    expect(envWrites()).toHaveLength(0);
  });

  it.each(["agent", "workspace"])("protects an explicit %s Variables save during agent deployment", async (view) => {
    const saveVariables = view === "workspace" ? (await import("@/lib/dokploy")).saveApplicationEnvironment : saveApplicationEnvironment;
    let release!: () => void;
    let started!: () => void;
    const writing = new Promise<void>((resolve) => { started = resolve; });
    const delay = new Promise<void>((resolve) => { release = resolve; });
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.includes("application.saveEnvironment") && String(init.body).includes("Switchyard-provided")) {
        started();
        await delay;
      }
      return base(url, init);
    });
    const deploy = applicationAction("app-1", "deploy");
    await writing;
    const before = fetchMock.mock.calls.length;
    const save = saveVariables("app-1", "PORT=9000\nTOKEN=rotated");
    // Give the second request a turn while the first write is still held.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fetchMock).toHaveBeenCalledTimes(before);
    expect(fetchMock.mock.calls.filter(([url]) => url.includes("application.saveEnvironment"))).toHaveLength(1);
    release();
    await Promise.all([deploy, save]);
    expect(detail.env).toBe("PORT=9000\nTOKEN=rotated");
  });

  it.each(["deploy", "redeploy"] as const)("saves variables only after a %s that has already read them", async (action) => {
    detail.env = "PORT=9000";
    let release!: () => void;
    let started!: () => void;
    const reading = new Promise<void>((resolve) => { started = resolve; });
    const delay = new Promise<void>((resolve) => { release = resolve; });
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.endsWith(`application.${action}`)) {
        started();
        await delay;
      }
      return base(url, init);
    });
    const deploy = applicationAction("app-1", action);
    await reading;
    const save = saveApplicationEnvironment("app-1", "PORT=9000\nTOKEN=rotated");
    // Enough time for a save that doesn't wait. It also writes a file.
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    release();
    await Promise.all([deploy, save]);
    expect(writes.map(({ procedure }) => procedure)).toEqual([`application.${action}`, "application.saveEnvironment"]);
    expect(detail.env).toBe("PORT=9000\nTOKEN=rotated");
  });

  it("keeps aliases on the managed listener while preserving their path and TLS", async () => {
    detail.env = withManagedAppPort("", 3000);
    detail.domains = [domain(3000), { ...domain(3000), domainId: "alias", host: "alias.example.test", https: false, path: "/alias" }];
    await updateDomain("domain-1", domain(8080));
    expect(managedAppPort(detail.env)).toBe(8080);
    expect(detail.domains[1]).toMatchObject({ port: 8080, https: false, path: "/alias", host: "alias.example.test" });
  });

  describe("a new version that listens on another port", () => {
    const own = { ...domain(3000), domainId: "own", host: "shop.example.test", uniqueConfigKey: 20 };
    const admin = { ...domain(9000), domainId: "admin", host: "admin.example.test", uniqueConfigKey: 5 };
    const ports = () => Object.fromEntries(detail.domains.map(({ domainId, port }) => [domainId, port]));
    beforeEach(() => {
      detail.env = withManagedAppPort("", 3000);
      detail.domains = [admin, { ...domain(3000), uniqueConfigKey: 10 }, own].map((one) => ({ ...one }));
    });

    it("takes the addresses along that led to the port before, and no other", async () => {
      await moveAppPort("app-1", 8080);
      expect(ports()).toEqual({ admin: 9000, "domain-1": 8080, own: 8080 });
      expect(managedAppPort(detail.env)).toBe(8080);
      writes = [];
      await moveAppPort("app-1", 8080);
      expect(writes).toEqual([]);
    });

    it("is told its port before it starts, while the addresses still lead to the one from before", async () => {
      await applicationAction("app-1", "deploy", 8080);
      expect(managedAppPort(detail.env)).toBe(8080);
      expect(ports()).toEqual({ admin: 9000, "domain-1": 3000, own: 3000 });
    });

    it("finishes the next time what broke off in between", async () => {
      const answer = fetchMock.getMockImplementation()!;
      let left = 1;
      fetchMock.mockImplementation(async (url: string, init: RequestInit) =>
        (url.includes("domain.update") && left-- <= 0 ? new Response("", { status: 500 }) : answer(url, init)));
      await expect(moveAppPort("app-1", 8080)).rejects.toThrow();
      expect(Object.values(ports()).filter((port) => port === 8080)).toHaveLength(1);
      fetchMock.mockImplementation(answer);
      await moveAppPort("app-1", 8080);
      expect(ports()).toEqual({ admin: 9000, "domain-1": 8080, own: 8080 });
      expect(managedAppPort(detail.env)).toBe(8080);
    });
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

describe("an app with several copies", () => {
  it("starts all of them, because Dokploy starts one", async () => {
    await applicationAction("app-1", "start");
    detail.replicas = 3;
    await applicationAction("app-1", "stop");
    await applicationAction("app-1", "deploy");
    expect(scaleService).not.toHaveBeenCalled();
    await applicationAction("app-1", "start");
    expect(vi.mocked(scaleService).mock.calls).toEqual([["web", 3]]);
  });

  it("counts as started when Docker can't start the others, and leaves other servers alone", async () => {
    detail.replicas = 3;
    vi.mocked(scaleService).mockRejectedValueOnce(new Error("no Docker"));
    await applicationAction("app-1", "start");
    detail.serverId = "server-2";
    await applicationAction("app-1", "start");
    expect(scaleService).toHaveBeenCalledTimes(1);
    expect(writes.map(({ procedure }) => procedure)).toEqual(["application.start", "application.start"]);
  });

  it("starts the others of an app that takes longer than we wait for Dokploy, but none if Dokploy refuses", async () => {
    detail.replicas = 3;
    const answer = fetchMock.getMockImplementation()!;
    const start = (result: () => Response) => fetchMock.mockImplementation(async (url: string, init: RequestInit) =>
      url.endsWith("application.start") ? result() : answer(url, init));
    start(() => Response.json({ message: "Permission denied", code: "UNAUTHORIZED" }, { status: 401 }));
    await expect(applicationAction("app-1", "start")).rejects.toMatchObject({ status: 403 });
    expect(scaleService).not.toHaveBeenCalled();
    start(() => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); });
    await expect(applicationAction("app-1", "start")).rejects.toThrow("Dokploy has not answered yet.");
    expect(vi.mocked(scaleService).mock.calls).toEqual([["web", 3]]);
  });
});

describe("an app with a published port", () => {
  // Swarm can't start a second container with the port, so Dokploy's own order, the new version first, never works.
  // On the way back the old version could wait for the port too, and Dokploy would deploy nothing else for ten minutes.
  const back = { Parallelism: 1, Order: "stop-first" };
  const stopFirst = { updateConfigSwarm: { ...back, FailureAction: "rollback" }, rollbackConfigSwarm: back };
  const none = { updateConfigSwarm: null, rollbackConfigSwarm: null };
  const own = { Parallelism: 2, Order: "stop-first" };
  const port = { portId: "port-1", publishedPort: 8080, publishMode: "host" };
  const rules = () => writes.filter(({ procedure }) => procedure === "application.update").map(({ body: { applicationId, ...rest } }) => (expect(applicationId).toBe("app-1"), rest));
  const steps = () => writes.map(({ procedure }) => procedure).filter((name) => name !== "application.saveEnvironment");
  beforeEach(() => Object.assign(detail, { env: "PORT=3000", applicationStatus: "done", deployments: [{ deploymentId: "one", status: "done" }] }));

  it("stops the old version first from the moment it has the port", async () => {
    await createPort("app-1", { publishedPort: 8080, targetPort: 80, protocol: "tcp", publishMode: "host" });
    expect(rules()).toEqual([stopFirst]);
    await createPort("app-1", { publishedPort: 8081, targetPort: 81, protocol: "tcp", publishMode: "host" });
    expect(rules()).toEqual([stopFirst]);
  });

  it.each([
    ["Deploy", () => applicationAction("app-1", "deploy"), "application.deploy"],
    ["Redeploy", () => applyDeployOptions("app-1", { kind: "redeploy" }), "application.redeploy"],
  ])("gets the rule before %s if it has the port from an earlier version", async (_, deploy, procedure) => {
    detail.ports = [port];
    await deploy();
    expect(steps()).toEqual(["application.update", procedure]);
    expect(rules()).toEqual([stopFirst]);
  });

  it.each([
    ["a rule of its own", { ports: [port], updateConfigSwarm: own }],
    ["both rules", { ports: [port], ...stopFirst }],
    ["a port that Swarm shares out itself", { ports: [{ ...port, publishMode: "ingress" }] }],
    ["no port", { ports: [] }],
  ])("changes nothing before a deployment with %s", async (_, settings) => {
    Object.assign(detail, settings);
    await applicationAction("app-1", "deploy");
    expect(steps()).toEqual(["application.deploy"]);
  });

  it("counts every port where Docker can't share one out, because it is opened on the server itself there", async () => {
    vi.stubEnv("SWITCHYARD_NO_IPVS", "1");
    detail.ports = [{ ...port, publishMode: "ingress" }];
    await applicationAction("app-1", "deploy");
    expect(rules()).toEqual([stopFirst]);
  });

  it("keeps somebody's own rule for the way back, and adds one that is missing", async () => {
    Object.assign(detail, { ports: [port], rollbackConfigSwarm: own });
    await applicationAction("app-1", "deploy");
    expect(rules()).toEqual([{ updateConfigSwarm: stopFirst.updateConfigSwarm }]);
    detail.rollbackConfigSwarm = null;
    await applicationAction("app-1", "deploy");
    expect(rules().slice(1)).toEqual([{ rollbackConfigSwarm: back }]);
  });

  it("goes back to Dokploy's order with its last port, unless somebody has set the rules", async () => {
    detail.ports = [port, { ...port, portId: "port-2" }];
    Object.assign(detail, { updateConfigSwarm: { FailureAction: "rollback", Order: "stop-first", Parallelism: 1 }, rollbackConfigSwarm: back });
    await deletePort("port-1", "app-1");
    expect(rules()).toEqual([]);
    await deletePort("port-2", "app-1");
    expect(rules()).toEqual([none]);
    expect(steps()).toEqual(["port.delete", "application.update", "port.delete"]);

    Object.assign(detail, { ports: [port], updateConfigSwarm: own, rollbackConfigSwarm: own });
    await deletePort("port-1", "app-1");
    expect(rules()).toEqual([none]);
    Object.assign(detail, { ports: [port], updateConfigSwarm: { ...stopFirst.updateConfigSwarm, Delay: 5 }, rollbackConfigSwarm: null });
    await deletePort("port-1", "app-1");
    expect(rules()).toEqual([none]);
    await expect(deletePort("port-1", "app-1")).rejects.toThrow("Port not found in this application.");
  });

  it("isn't deployed while another service has the port, because the old version would stop for nothing", async () => {
    Object.assign(detail, { appName: "web-abc", ports: [port, { ...port, portId: "port-2", publishedPort: 9000, publishMode: "ingress" }] });
    vi.mocked(findPortOwner).mockResolvedValue({ port: 8080, owner: "other-app" });
    const refused = "Port 8080 of the server is used by another service (other-app). Stop that one, or choose another port under Networking.";
    await expect(applicationAction("app-1", "deploy")).rejects.toThrow(refused);
    expect(await deployOptionsAction("app-1", { kind: "redeploy" })).toEqual({ ok: false, error: refused });
    expect(writes).toEqual([]);
    expect(findPortOwner).toHaveBeenLastCalledWith("web-abc", [port]);
    // With Dokploy's order, a push to the repository fails while the old version goes on.
    await createPort("app-1", { publishedPort: 8081, targetPort: 81, protocol: "tcp", publishMode: "host" });
    expect(detail.ports).toHaveLength(3);
    expect(rules()).toEqual([]);

    vi.mocked(findPortOwner).mockRejectedValueOnce(new Error("no Docker here"));
    await applicationAction("app-1", "deploy");
    expect(rules()).toEqual([stopFirst]);
    detail.serverId = "another-server";
    await applicationAction("app-1", "deploy");
    expect(steps().filter((step) => step === "application.deploy")).toHaveLength(2);
    vi.mocked(findPortOwner).mockResolvedValue(null);
  });

  it("can be deployed by somebody who may not change it, and keeps a new port if the rule can't be saved", async () => {
    detail.ports = [port];
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => url.endsWith("application.update")
      ? Response.json({ message: "Permission denied", code: "UNAUTHORIZED" }, { status: 401 }) : answer(url, init));
    await applicationAction("app-1", "deploy");
    expect(steps()).toEqual(["application.deploy"]);
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => url.endsWith("application.update")
      ? new Response("broken", { status: 500 }) : answer(url, init));
    await createPort("app-1", { publishedPort: 8081, targetPort: 81, protocol: "tcp", publishMode: "host" });
    expect(detail.ports).toHaveLength(2);
    await expect(applicationAction("app-1", "deploy")).rejects.toThrow("application.update failed (500)");
  });
});
