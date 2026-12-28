import { beforeEach, describe, expect, it, vi } from "vitest";

const { loadWorkspace, readDeploymentLogs } = vi.hoisted(() => ({
  loadWorkspace: vi.fn(),
  readDeploymentLogs: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/agent/lib/dokploy", () => ({ loadWorkspace, readDeploymentLogs }));
vi.mock("@/agent/lib/deployment-logs", () => import("./deployment-logs"));
vi.mock("next/navigation", () => ({
  unstable_rethrow: (error: unknown) => {
    if (error instanceof Error && error.message === "NEXT_REDIRECT") throw error;
  },
}));

import { GET } from "@/app/api/agent/services/deployment-logs/route";
import { parseAnsi } from "./ansi";
import { BUILD_LOG_CHARACTER_LIMIT } from "./deployment-build-logs";

const visibleServices = [{
  id: "app",
  kind: "application",
  env: "TOKEN=private-build-sentinel",
  deployments: [{ deploymentId: "newer", status: "done" }, { deploymentId: "requested", status: "error" }],
}];
const request = (query = "serviceId=app&deploymentId=requested") =>
  new Request(`http://localhost/api/agent/services/deployment-logs?${query}`);

beforeEach(() => {
  vi.clearAllMocks();
  loadWorkspace.mockResolvedValue({ services: visibleServices });
  readDeploymentLogs.mockResolvedValue("Build finished");
});

describe("deployment logs endpoint", () => {
  it("reads the exact deployment after checking the current user's workspace", async () => {
    readDeploymentLogs.mockResolvedValue("\u001b[32mBuild finished\u001b[0m");
    const response = await GET(request());
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.status).toBe("error");
    expect(parseAnsi(data.logs)).toEqual({ text: "Build finished", spans: [{ text: "Build finished", style: { color: "rgb(74, 222, 128)" } }] });
    expect(readDeploymentLogs).toHaveBeenCalledWith("requested");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("reads successful deployments and returns their final state", async () => {
    const response = await GET(request("serviceId=app&deploymentId=newer"));
    expect(await response.json()).toEqual({ logs: "Build finished", status: "done" });
    expect(readDeploymentLogs).toHaveBeenCalledWith("newer");
  });

  it("keeps failed Compose build output readable when its YAML is invalid", async () => {
    loadWorkspace.mockResolvedValue({ services: [{ ...visibleServices[0], kind: "compose", env: null,
      composeFile: "services:\n  app:\n    environment: { PASSWORD: malformed-private\n" }] });
    readDeploymentLogs.mockResolvedValue("Cannot parse YAML at line 3: malformed-private");
    const response = await GET(request());
    expect(response.status).toBe(200);
    const { logs } = await response.json();
    expect(logs).toContain("Cannot parse YAML at line 3:");
    expect(logs).not.toContain("malformed-private");
  });

  it("redacts server-resolved secrets and strips embedded terminal payloads", async () => {
    readDeploymentLogs.mockResolvedValue("private-\u001b[31mbuild-sentinel\u001b[0m\n\u001b]0;hidden-value\u0007Authorization: Bearer another-private-token");
    const response = await GET(request());
    const { logs } = await response.json();
    expect(logs).toBe("***\nAuthorization: ***");
    expect(logs).not.toContain("sentinel");
    expect(logs).not.toContain("hidden-value");
  });

  it("requires both service and deployment identifiers", async () => {
    expect((await GET(request("serviceId=app"))).status).toBe(400);
    expect((await GET(request("deploymentId=requested"))).status).toBe(400);
    expect(loadWorkspace).not.toHaveBeenCalled();
    expect(readDeploymentLogs).not.toHaveBeenCalled();
  });

  it("rejects oversized or malformed identifiers before loading a workspace", async () => {
    expect((await GET(request(`serviceId=${"a".repeat(257)}&deploymentId=requested`))).status).toBe(400);
    expect((await GET(request("serviceId=app&deploymentId=..%2Fprivate"))).status).toBe(400);
    expect(loadWorkspace).not.toHaveBeenCalled();
    expect(readDeploymentLogs).not.toHaveBeenCalled();
  });

  it("redacts a private key before bounding so its opening marker cannot be lost", async () => {
    const keyLine = "secret-key-fragment".repeat(256) + "\n";
    readDeploymentLogs.mockResolvedValue(`-----BEGIN PRIVATE KEY-----\n${keyLine.repeat(Math.ceil(BUILD_LOG_CHARACTER_LIMIT / keyLine.length) + 1)}-----END PRIVATE KEY-----\nBuild complete`);
    const response = await GET(request());
    const { logs } = await response.json();
    expect(logs).toBe("***\nBuild complete");
    expect(logs).not.toContain("secret-key-fragment");
  });

  it("rejects invisible services and deployments from another service", async () => {
    expect((await GET(request("serviceId=hidden&deploymentId=requested"))).status).toBe(403);
    expect((await GET(request("serviceId=app&deploymentId=foreign"))).status).toBe(403);
    expect(readDeploymentLogs).not.toHaveBeenCalled();
  });

  it("rechecks visibility for each user request without a shared allowlist", async () => {
    expect((await GET(request())).status).toBe(200);
    loadWorkspace.mockResolvedValue({ services: [] });
    expect((await GET(request())).status).toBe(403);
    expect(loadWorkspace).toHaveBeenCalledTimes(2);
    expect(readDeploymentLogs).toHaveBeenCalledTimes(1);
  });

  it("fails closed when the workspace cannot be authorized", async () => {
    loadWorkspace.mockRejectedValue(new Error("backend unavailable"));
    expect((await GET(request())).status).toBe(503);
    expect(readDeploymentLogs).not.toHaveBeenCalled();
  });

  it("returns a safe error if Dokploy refuses the log read", async () => {
    readDeploymentLogs.mockRejectedValue(new Error("internal response details"));
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Deployment logs unavailable.", code: "unavailable" });
  });

  it("preserves login redirects from per-user authentication", async () => {
    const redirect = new Error("NEXT_REDIRECT");
    loadWorkspace.mockRejectedValue(redirect);
    await expect(GET(request())).rejects.toBe(redirect);
    expect(readDeploymentLogs).not.toHaveBeenCalled();
  });
});
