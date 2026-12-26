import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../app/api/services/config/route";
import type { LiveConfig } from "./config-as-code-plan";

const mocks = vi.hoisted(() => ({
  verifySessionForRequest: vi.fn(), roleForSession: vi.fn(), request: vi.fn(), updateApplication: vi.fn(),
  saveChosenAppBuilder: vi.fn(), serviceCronSettings: vi.fn(), saveServiceCron: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("./dokploy", async original => ({ ...await original<typeof import("./dokploy")>(), ...mocks }));
vi.mock("./builder-auto", () => ({ saveChosenAppBuilder: mocks.saveChosenAppBuilder }));
vi.mock("./service-cron-server", () => mocks);

const origin = "https://dashboard.test";
const applicationId = "app";
const tree = [{
  projectId: "project", environments: [{ environmentId: "production", applications: [{ applicationId }] }],
}];
const app = {
  applicationId, environmentId: "production", sourceType: "git", command: "node old", buildType: "nixpacks",
  dockerContextPath: "/web", dockerBuildStage: "web", env: "PORT=9000\nSECRET=private",
  replicas: 2, watchPaths: ["src/**"], restartPolicySwarm: { Delay: 10e9, Condition: "any" },
  healthCheckSwarm: { Interval: 2e9, Retries: 2 }, password: "private", refreshToken: "private",
};
function call(body: object, from = origin) {
  return POST(new Request(origin + "/api/services/config", {
    method: "POST", headers: { "Content-Type": "application/json", origin: from },
    body: JSON.stringify({ applicationId, ...body }),
  }));
}
async function read(): Promise<LiveConfig> {
  const response = await call({ action: "read" });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  return response.json();
}
async function apply(config: unknown) {
  return call({ action: "apply", file: "switchyard.json", text: JSON.stringify(config), version: (await read()).version });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.verifySessionForRequest.mockResolvedValue({ tree, session: { dokployCookie: "private" } });
  mocks.roleForSession.mockResolvedValue("editor");
  mocks.request.mockResolvedValue(app);
  mocks.serviceCronSettings.mockResolvedValue({ cronSchedule: null });
});

describe("live app config", () => {
  it("rejects cross-site writes before credentials or settings are loaded", async () => {
    expect((await call({ action: "apply" }, "https://elsewhere.test")).status).toBe(403);
    expect(mocks.verifySessionForRequest).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("checks session, editor role and fresh application scope before each read and apply", async () => {
    const { version } = await read();
    vi.clearAllMocks();
    const change = { action: "apply", version, file: "railway.toml", text: "deploy.numReplicas = 3" };
    mocks.verifySessionForRequest.mockRejectedValueOnce({ status: 401 });
    expect((await call(change)).status).toBe(401);
    mocks.roleForSession.mockResolvedValueOnce("member");
    expect((await call(change)).status).toBe(403);
    mocks.verifySessionForRequest.mockResolvedValueOnce({ tree: [] });
    expect((await call(change)).status).toBe(403);
    expect((await call({ action: "read", applicationId: "other" })).status).toBe(403);
    expect(mocks.request).not.toHaveBeenCalled();
    mocks.request.mockResolvedValueOnce({ ...app, environmentId: "staging" });
    expect((await call(change)).status).toBe(403);
    expect(mocks.serviceCronSettings).not.toHaveBeenCalled();
    expect(mocks.updateApplication).not.toHaveBeenCalled();
  });

  it("returns only the config projection including explicitly requested commands", async () => {
    mocks.serviceCronSettings.mockResolvedValueOnce({ cronSchedule: "0 5 * * *" });
    const live = await read();
    expect(JSON.stringify(live)).not.toContain("private");
    expect(live.config.deploy).toEqual({ numReplicas: 2, startCommand: "node old", restartPolicyType: "ALWAYS", cronSchedule: "0 5 * * *" });
    expect(live.config.build).toEqual({ builder: "NIXPACKS", watchPatterns: ["src/**"] });
    expect(live.port).toBe(9000);
    expect(mocks.updateApplication).not.toHaveBeenCalled();
  });

  it("refuses stale previews and invalid or unsupported imports before writing", async () => {
    const { version } = await read();
    mocks.request.mockResolvedValueOnce({ ...app, replicas: 3 });
    expect((await call({ action: "apply", file: "railway.toml", text: "deploy.numReplicas = 1", version })).status).toBe(409);
    expect((await apply({ build: { builder: "DOCKERFILE" }, deploy: { healthcheckPath: "//host" } })).status).toBe(400);
    expect((await apply({ build: { buildCommand: "echo build" }, deploy: { preDeployCommand: "echo run" } })).status).toBe(400);
    expect((await apply({ deploy: { numReplicas: 4, cronSchedule: "0 4 * * *", startCommand: "" } })).status).toBe(400);
    expect(mocks.updateApplication).not.toHaveBeenCalled();
    expect(mocks.saveChosenAppBuilder).not.toHaveBeenCalled();
    expect(mocks.saveServiceCron).not.toHaveBeenCalled();
  });

  it("applies only allowlisted fields, preserves Swarm settings and pins health checks to localhost", async () => {
    const { version } = await read();
    const text = `[build]
      builder = "DOCKERFILE"
      dockerfilePath = "web/Dockerfile"
      watchPatterns = ["web/**", "!web/test/**"]
      buildCommand = "ignored"
      [deploy]
      startCommand = "node app"
      numReplicas = 3
      healthcheckPath = "/ready"
      healthcheckTimeout = 12
      restartPolicyType = "ON_FAILURE"
      restartPolicyMaxRetries = 0
      cronSchedule = "5 * * * *"
      preDeployCommand = ["ignored"]
      env = "ignored"`;
    const response = await call({ action: "apply", file: "switchyard.toml", text, version, port: 8888, env: "ignored" });
    expect(response.status).toBe(200);
    expect(mocks.saveChosenAppBuilder).toHaveBeenCalledExactlyOnceWith(applicationId, expect.objectContaining({
      buildType: "dockerfile", dockerfile: "web/Dockerfile", dockerContextPath: "/web", dockerBuildStage: "web",
    }));
    expect(mocks.updateApplication).toHaveBeenCalledExactlyOnceWith(applicationId, {
      command: "node app", replicas: 3, watchPaths: ["web/**", "!web/test/**"],
      restartPolicySwarm: { Condition: "on-failure", Delay: 10e9, MaxAttempts: 0 },
      healthCheckSwarm: { ...app.healthCheckSwarm, Timeout: 12e9, Test: ["CMD", "curl", "-fsS", "-o", "/dev/null", "http://127.0.0.1:9000/ready"] },
    });
    expect(mocks.saveServiceCron).toHaveBeenCalledExactlyOnceWith(applicationId, "5 * * * *", "node app", null);
  });

  it("keeps a custom probe and skips source-only fields for image apps", async () => {
    const Test = ["CMD-SHELL", "custom private"];
    mocks.request.mockResolvedValue({ ...app, sourceType: "docker", healthCheckSwarm: { Test } });
    const response = await apply({
      build: { builder: "RAILPACK", watchPatterns: ["test"] },
      deploy: { healthcheckPath: "/ready", healthcheckTimeout: 20 },
    });
    expect(await response.json()).toEqual({ applied: ["deploy.healthcheckTimeout"] });
    expect(mocks.saveChosenAppBuilder).not.toHaveBeenCalled();
    expect(mocks.updateApplication).toHaveBeenCalledExactlyOnceWith(applicationId, { healthCheckSwarm: { Test, Timeout: 20e9 } });
  });

  it("refreshes the existing schedule's command when a trusted user changes startCommand", async () => {
    mocks.serviceCronSettings.mockResolvedValue({ cronSchedule: "0 4 * * *" });
    expect((await apply({ deploy: { startCommand: "node next" } })).status).toBe(200);
    expect(mocks.saveServiceCron).toHaveBeenCalledExactlyOnceWith(applicationId, "0 4 * * *", "node next", "0 4 * * *");
  });

  it("never echoes the RPC body or command when a mutation fails", async () => {
    mocks.updateApplication.mockRejectedValueOnce(new Error("env=private"));
    const response = await apply({ deploy: { startCommand: "run --token=private" } });
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("private");
    mocks.updateApplication.mockRejectedValueOnce({ status: 401 });
    expect((await apply({ deploy: { numReplicas: 3 } })).status).toBe(401);
  });
});
