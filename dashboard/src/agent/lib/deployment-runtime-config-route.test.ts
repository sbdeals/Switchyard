import { beforeEach, describe, expect, it, vi } from "vitest";

const { loadWorkspace, readCurrentSwarmConfiguration } = vi.hoisted(() => ({
  loadWorkspace: vi.fn(), readCurrentSwarmConfiguration: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/agent/lib/dokploy", () => ({ loadWorkspace }));
vi.mock("@/agent/lib/docker", () => ({ readCurrentSwarmConfiguration }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: (error: unknown) => { if (error instanceof Error && error.message === "NEXT_REDIRECT") throw error; },
}));

import { GET } from "@/app/api/agent/services/deployment-runtime-config/route";

const service = { id: "app", appName: "owned-app", kind: "application", serverId: null, deployments: [{ deploymentId: "selected" }] };
const request = (query = "serviceId=app&deploymentId=selected") => new Request(`http://localhost/api/agent/services/deployment-runtime-config?${query}`);

beforeEach(() => {
  vi.clearAllMocks();
  loadWorkspace.mockResolvedValue({ services: [service] });
  readCurrentSwarmConfiguration.mockResolvedValue({ replicas: 1, restartPolicy: "any" });
});

describe("current deployment runtime configuration endpoint", () => {
  it("reads current Swarm settings only after validating the visible deployment", async () => {
    const req = request("serviceId=app&deploymentId=selected&appName=foreign");
    const response = await GET(req);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ configuration: { replicas: 1, restartPolicy: "any" }, message: null });
    expect(readCurrentSwarmConfiguration).toHaveBeenCalledWith("owned-app", new Set(["owned-app"]), req.signal);
  });

  it("never returns extra inspection properties", async () => {
    readCurrentSwarmConfiguration.mockResolvedValue({ replicas: 0, restartPolicy: "none", env: ["TOKEN=secret-sentinel"], credentials: "hidden" });
    const response = await GET(request());
    expect(await response.json()).toEqual({ configuration: { replicas: 0, restartPolicy: "none" }, message: null });
  });

  it("validates identifiers before workspace or Docker reads", async () => {
    for (const query of ["", "serviceId=app", "serviceId=app&deploymentId=..%2Fother", `serviceId=app&deploymentId=${"x".repeat(129)}`]) {
      expect((await GET(request(query))).status).toBe(400);
    }
    expect(loadWorkspace).not.toHaveBeenCalled();
    expect(readCurrentSwarmConfiguration).not.toHaveBeenCalled();
  });

  it("revalidates visibility each time and rejects mismatched service/deployment pairs", async () => {
    expect((await GET(request())).status).toBe(200);
    loadWorkspace.mockResolvedValue({ services: [] });
    expect((await GET(request())).status).toBe(403);
    loadWorkspace.mockResolvedValue({ services: [service] });
    expect((await GET(request("serviceId=app&deploymentId=other"))).status).toBe(403);
    expect(readCurrentSwarmConfiguration).toHaveBeenCalledTimes(1);
  });

  it.each(["remote-server", undefined])("does not inspect a local engine when serverId is %s", async (serverId) => {
    loadWorkspace.mockResolvedValue({ services: [{ ...service, serverId }] });
    expect(await (await GET(request())).json()).toMatchObject({ configuration: null, message: expect.stringContaining("verified local") });
    expect(readCurrentSwarmConfiguration).not.toHaveBeenCalled();
  });

  it("does not invent a single Swarm configuration for a compose stack", async () => {
    loadWorkspace.mockResolvedValue({ services: [{ ...service, kind: "compose" }] });
    expect(await (await GET(request())).json()).toMatchObject({ configuration: null, message: expect.stringContaining("single application Swarm spec") });
    expect(readCurrentSwarmConfiguration).not.toHaveBeenCalled();
  });

  it("explains that a missing Swarm service may not exist yet", async () => {
    readCurrentSwarmConfiguration.mockResolvedValue(null);
    expect(await (await GET(request())).json()).toMatchObject({ configuration: null, message: expect.stringContaining("may not have been created yet") });
  });

  it("preserves auth failures without exposing daemon details", async () => {
    loadWorkspace.mockRejectedValue(Object.assign(new Error("sensitive"), { status: 401 }));
    expect((await GET(request())).status).toBe(401);
    expect(readCurrentSwarmConfiguration).not.toHaveBeenCalled();
    loadWorkspace.mockResolvedValue({ services: [service] });
    readCurrentSwarmConfiguration.mockRejectedValue(new Error("sensitive daemon details"));
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Current Swarm configuration unavailable.", code: "unavailable" });
  });

  it("preserves framework redirects", async () => {
    const redirect = new Error("NEXT_REDIRECT");
    loadWorkspace.mockRejectedValue(redirect);
    await expect(GET(request())).rejects.toBe(redirect);
  });
});
