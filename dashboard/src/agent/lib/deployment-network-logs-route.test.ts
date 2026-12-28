import { beforeEach, describe, expect, it, vi } from "vitest";

const { loadWorkspace, readDeploymentNetworkLogs } = vi.hoisted(() => ({ loadWorkspace: vi.fn(), readDeploymentNetworkLogs: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/agent/lib/dokploy", () => ({ loadWorkspace }));
vi.mock("@/agent/lib/deployment-network-logs", () => ({ readDeploymentNetworkLogs }));
vi.mock("next/navigation", () => ({ unstable_rethrow: (error: unknown) => { if (error instanceof Error && error.message === "NEXT_REDIRECT") throw error; } }));

import { GET } from "@/app/api/agent/services/deployment-network-logs/route";
const service = { id: "app", kind: "application", deployments: [{ deploymentId: "mine" }] };
const request = (query = "serviceId=app&deploymentId=mine") => new Request(`http://localhost/api/agent/services/deployment-network-logs?${query}`);

beforeEach(() => {
  vi.clearAllMocks();
  loadWorkspace.mockResolvedValue({ services: [service] });
  readDeploymentNetworkLogs.mockResolvedValue({ state: "ready", entries: [] });
});

describe("deployment network logs authorization", () => {
  it("revalidates the current workspace before reading the exact service and deployment", async () => {
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(loadWorkspace).toHaveBeenCalledWith({ includeRuntime: false, serviceIds: ["app"] });
    expect(readDeploymentNetworkLogs).toHaveBeenCalledWith(service, "mine");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    loadWorkspace.mockResolvedValue({ services: [] });
    expect((await GET(request())).status).toBe(403);
    expect(readDeploymentNetworkLogs).toHaveBeenCalledTimes(1);
  });

  it.each(["serviceId=app", "serviceId=app&deploymentId=", "serviceId=app&deploymentId=..%2Fother", `serviceId=${"x".repeat(129)}&deploymentId=mine`])("rejects invalid input before reading: %s", async (query) => {
    expect((await GET(request(query))).status).toBe(400);
    expect(loadWorkspace).not.toHaveBeenCalled();
    expect(readDeploymentNetworkLogs).not.toHaveBeenCalled();
  });

  it.each(["serviceId=app&deploymentId=foreign", "serviceId=foreign&deploymentId=mine"])("rejects cross-service reads: %s", async (query) => {
    expect((await GET(request(query))).status).toBe(403);
    expect(readDeploymentNetworkLogs).not.toHaveBeenCalled();
  });

  it.each([401, 403])("preserves auth failure status %s and never reads host logs", async (status) => {
    loadWorkspace.mockRejectedValue(Object.assign(new Error("private error"), { status }));
    expect((await GET(request())).status).toBe(status);
    expect(readDeploymentNetworkLogs).not.toHaveBeenCalled();
  });

  it("fails closed and omits backend error details", async () => {
    loadWorkspace.mockRejectedValue(new Error("TOKEN=private-value"));
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("private-value");
    expect(readDeploymentNetworkLogs).not.toHaveBeenCalled();
  });
});
