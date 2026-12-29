import { beforeEach, describe, expect, it, vi } from "vitest";

const { loadWorkspace, readDeploymentRuntimeLogs } = vi.hoisted(() => ({
  loadWorkspace: vi.fn(), readDeploymentRuntimeLogs: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/agent/lib/dokploy", () => ({ loadWorkspace }));
vi.mock("@/agent/lib/docker", () => ({ readDeploymentRuntimeLogs }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: (error: unknown) => {
    if (error instanceof Error && error.message === "NEXT_REDIRECT") throw error;
  },
}));

import { GET } from "@/app/api/agent/services/deployment-runtime-logs/route";

const since = Date.parse("2026-11-01T10:00:00Z");
const service = {
  id: "app", appName: "owned-app", kind: "application", env: "TOKEN=runtime-secret-sentinel", serverId: null,
  deployments: [{ deploymentId: "selected", status: "done", startedAt: new Date(since).toISOString(), createdAt: new Date(since).toISOString() }],
};
const request = (query = "serviceId=app&deploymentId=selected") => new Request(`http://localhost/api/agent/services/deployment-runtime-logs?${query}`);

beforeEach(() => {
  vi.clearAllMocks();
  loadWorkspace.mockResolvedValue({ services: [service] });
  readDeploymentRuntimeLogs.mockResolvedValue({ lines: [{ ts: since + 1000, text: "started", stream: "stdout" }], containers: 1, truncated: false });
});

describe("deployment runtime logs endpoint", () => {
  it("resolves service ownership and time bounds from the workspace for every request", async () => {
    const req = request("serviceId=app&deploymentId=selected&app=foreign&since=0");
    const response = await GET(req);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toMatchObject({
      lines: [{ ts: since + 1000, text: "started", severity: "info" }], since, until: null, live: true,
    });
    expect(readDeploymentRuntimeLogs).toHaveBeenCalledWith("owned-app", {
      since, until: null, containersUntil: null, live: true,
    }, new Set(["owned-app"]), req.signal);
    loadWorkspace.mockResolvedValue({ services: [] });
    expect((await GET(request())).status).toBe(403);
    expect(readDeploymentRuntimeLogs).toHaveBeenCalledTimes(1);
  });

  it("redacts both known secrets and credentials split by ANSI styles", async () => {
    readDeploymentRuntimeLogs.mockResolvedValue({
      lines: [{ ts: since, text: "runtime-\u001b[31msecret-sentinel https://user:password@example.invalid/path TOKEN=hidden" }],
      containers: 1, truncated: false,
    });
    const response = await GET(request());
    const body = await response.text();
    expect(body).toContain("***");
    expect(body).not.toMatch(/runtime-secret|sentinel|user:password|hidden/);
  });

  it("scrubs historical task values without returning the server-side secret list", async () => {
    readDeploymentRuntimeLogs.mockResolvedValue({
      lines: [{ ts: since, text: "old-value-sentinel resolved-shared-sentinel" }],
      containers: 1, truncated: false, secrets: ["old-value-sentinel", "resolved-shared-sentinel", "never-logged-sentinel"],
    });
    const response = await GET(request());
    const body = await response.json();
    expect(body.lines[0].text).toBe("*** ***");
    expect(body).not.toHaveProperty("secrets");
    expect(JSON.stringify(body)).not.toContain("sentinel");
  });

  it("validates ids before any workspace or Docker access", async () => {
    for (const query of ["", "serviceId=app", "serviceId=app&deploymentId=..%2Fother", `serviceId=app&deploymentId=${"x".repeat(129)}`]) {
      expect((await GET(request(query))).status).toBe(400);
    }
    expect(loadWorkspace).not.toHaveBeenCalled();
    expect(readDeploymentRuntimeLogs).not.toHaveBeenCalled();
  });

  it("rejects deployments from another service", async () => {
    expect((await GET(request("serviceId=app&deploymentId=other"))).status).toBe(403);
    expect((await GET(request("serviceId=other&deploymentId=selected"))).status).toBe(403);
    expect(readDeploymentRuntimeLogs).not.toHaveBeenCalled();
  });

  it("never reads a local engine for a service on a remote server", async () => {
    loadWorkspace.mockResolvedValue({ services: [{ ...service, serverId: "remote" }] });
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ lines: [], live: false, message: expect.stringContaining("remote Dokploy server") });
    expect(readDeploymentRuntimeLogs).not.toHaveBeenCalled();
  });

  it("fails closed when the service's deployment server is unknown", async () => {
    loadWorkspace.mockResolvedValue({ services: [{ ...service, serverId: undefined }] });
    expect(await (await GET(request())).json()).toMatchObject({ lines: [], live: false, message: expect.stringContaining("server is unknown") });
    expect(readDeploymentRuntimeLogs).not.toHaveBeenCalled();
  });

  it("explains unavailable deployment times and retained containers", async () => {
    loadWorkspace.mockResolvedValue({ services: [{ ...service, deployments: [{ deploymentId: "selected", status: "done" }] }] });
    expect(await (await GET(request())).json()).toMatchObject({ lines: [], live: false, message: expect.stringContaining("reliable start time") });
    expect(readDeploymentRuntimeLogs).not.toHaveBeenCalled();
    loadWorkspace.mockResolvedValue({ services: [service] });
    readDeploymentRuntimeLogs.mockResolvedValue({ lines: [], containers: 0, truncated: false });
    expect(await (await GET(request())).json()).toMatchObject({ lines: [], message: expect.stringContaining("No retained containers") });
    readDeploymentRuntimeLogs.mockResolvedValue({ lines: [], containers: 1, truncated: false });
    expect(await (await GET(request())).json()).toMatchObject({ lines: [], message: expect.stringContaining("No runtime logs were recorded") });
    readDeploymentRuntimeLogs.mockResolvedValue({ lines: [], containers: 1, truncated: true });
    expect(await (await GET(request())).json()).toMatchObject({ lines: [], message: expect.stringContaining("very long lines are left out") });
  });

  it("does not guess which later restarts belong to a failed deployment without a finish", async () => {
    loadWorkspace.mockResolvedValue({ services: [{ ...service, deployments: [{ ...service.deployments[0], status: "error" }] }] });
    expect(await (await GET(request())).json()).toMatchObject({ lines: [], live: false, message: expect.stringContaining("no finish time") });
    expect(readDeploymentRuntimeLogs).not.toHaveBeenCalled();
  });

  it("fails closed on auth or workspace failure without exposing internal errors", async () => {
    loadWorkspace.mockRejectedValue(Object.assign(new Error("credential sentinel"), { status: 401 }));
    expect((await GET(request())).status).toBe(401);
    loadWorkspace.mockRejectedValue(new Error("credential sentinel"));
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("sentinel");
    expect(readDeploymentRuntimeLogs).not.toHaveBeenCalled();
  });

  it("keeps Docker failures actionable without returning internal details", async () => {
    readDeploymentRuntimeLogs.mockRejectedValue(new Error("sensitive internal failure"));
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Deployment runtime logs unavailable.", code: "unavailable" });
  });

  it("preserves framework redirects", async () => {
    const redirect = new Error("NEXT_REDIRECT");
    loadWorkspace.mockRejectedValue(redirect);
    await expect(GET(request())).rejects.toBe(redirect);
  });
});
