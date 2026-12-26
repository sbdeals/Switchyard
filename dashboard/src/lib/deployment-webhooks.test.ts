import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveProjectWebhook } from "./project-webhooks";
import { publicRequest } from "./platform/network";

vi.mock("server-only", () => ({}));
vi.mock("./platform/network", () => ({ assertPublicUrl: (url: string) => new URL(url), publicRequest: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: () => { throw new Error("Unexpected request context"); } }));

const projectId = "selected";
const organizationId = "org";
const app = { applicationId: "api" };
const env = { environmentId: "env", applications: [app], compose: [{ composeId: "svc" }] };
const project = { projectId, organizationId, environments: [env] };
const upstream = vi.fn();
const now = Date.parse("2026-12-25T00:00:00.000Z");

beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv("SWITCHYARD_STORE_URL", "");
  vi.stubEnv("DOKPLOY_URL", "http://dokploy.test");
  vi.stubEnv("DOKPLOY_EMAIL", "collector@example.test");
  vi.stubEnv("DOKPLOY_PASSWORD", "test");
  vi.stubGlobal("fetch", upstream);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  vi.mocked(publicRequest).mockResolvedValue({ status: 204, latencyMs: 1, hasHsts: true });
});

afterEach(() => {
  const store = (globalThis as { __switchyardPlatform?: { rows: Map<string, Buffer> } }).__switchyardPlatform;
  store?.rows.clear();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

async function setup() {
  await saveProjectWebhook({ projectId, organizationId }, {
    url: "https://receiver.example.test", secret: "s".repeat(32), events: ["deploy.succeeded", "deploy.failed"],
  });
  vi.setSystemTime(now + 1000);
  const { scanDeploymentWebhooks } = await import("./deployment-webhooks");
  upstream.mockImplementation(async (url: string, init: RequestInit) => {
    if (url.endsWith("/api/auth/sign-in/email")) {
      return new Response("{}", { headers: { "set-cookie": "dokploy=collector; Path=/" } });
    }
    expect(new Headers(init.headers).get("cookie")).toBe("dokploy=collector");
    if (url.endsWith("/api/project.all")) return Response.json([
      project, { ...project, projectId: "unrelated", environments: [{ applications: [{ applicationId: "other" }] }] },
    ]);
    const application = url.endsWith("application.one?applicationId=api");
    if (!application && !url.endsWith("compose.one?composeId=svc")) throw new Error("Unexpected service");
    const row = {
      status: application ? "done" : "error", deploymentId: application ? "d1" : "d2",
      finishedAt: new Date(now + 500).toISOString(), title: "private-title", env: "credentials",
    };
    return Response.json({
      ...(application ? app : { composeId: "svc" }), environmentId: "env",
      deployments: [
        row, row, { ...row, deploymentId: "pending", status: "running" },
        { ...row, deploymentId: "earlier", finishedAt: new Date(now - 1).toISOString() },
        { ...row, deploymentId: "foreign", applicationId: "other", composeId: "other" },
        { ...row, deploymentId: "wrong-kind", [application ? "composeId" : "applicationId"]: "other" },
      ],
    });
  });
  return scanDeploymentWebhooks;
}

describe("background deployment events", () => {
  it("does no Dokploy work without subscriptions or collector credentials", async () => {
    await (await import("./deployment-webhooks")).scanDeploymentWebhooks();
    await setup();
    vi.stubEnv("DOKPLOY_PASSWORD", "");
    vi.resetModules();
    await (await import("./deployment-webhooks")).scanDeploymentWebhooks();
    expect(upstream).not.toHaveBeenCalled();
  });

  it("reserves new terminal events once across repeated and concurrent scans and projects safe fields", async () => {
    const scan = await setup();
    await Promise.all([scan(), scan()]);
    await scan();
    expect(upstream.mock.calls.some(([url]) => url.includes("applicationId=other"))).toBe(false);
    const bodies = vi.mocked(publicRequest).mock.calls.map(([, options]) => JSON.parse(options!.body!));
    expect(bodies).toHaveLength(2);
    expect(bodies).toEqual(expect.arrayContaining([
      expect.objectContaining({ projectId, event: "deploy.succeeded", data: { deploymentId: "d1", serviceId: "api", environmentId: "env" } }),
      expect.objectContaining({ projectId, event: "deploy.failed", data: { deploymentId: "d2", serviceId: "svc", environmentId: "env" } }),
    ]));
    expect(JSON.stringify(bodies)).not.toMatch(/credentials|private-title|collector/);
  });

  it("drops moved and ambiguous services even with an active subscription", async () => {
    const scan = await setup();
    const fetch = upstream.getMockImplementation()!;
    upstream.mockImplementation(async (url, init) => {
      if (url.endsWith("/project.all")) return Response.json([
        project, { projectId: "other", environments: [{ applications: [app] }] },
      ]);
      if (url.endsWith("composeId=svc")) return Response.json({
        composeId: "svc", environmentId: "moved",
        deployments: [{ deploymentId: "d3", status: "error", createdAt: new Date().toISOString() }],
      });
      return fetch(url, init);
    });
    await scan();
    expect(upstream.mock.calls.some(([url]) => url.includes("application.one"))).toBe(false);
    expect(publicRequest).not.toHaveBeenCalled();
  });
});
