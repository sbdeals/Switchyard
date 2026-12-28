import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unstable_rethrow } from "next/navigation";
import { after } from "next/server";
import {
  appLifecycleAction,
  quickDeployGithubAction,
  quickDeployRepoAction,
  saveAppBuildTypeAction,
  updateAppGitBranchAction,
  updateGitDeployAction,
} from "../app/actions";
import { autoDetectAppBuilder, saveChosenAppBuilder } from "./builder-auto";
import { findTraefik } from "./docker";
import { resolveDefaultGitBranch } from "./dockerfile-detection";
import {
  applicationAction,
  createApplication,
  ensureAutoDomain,
  generateHostFor,
  getApplicationSource,
  listProjects,
  requireServiceOwnership,
  setAppAutoDeploy,
  setAppGithubSource,
  setAppGitSource,
  updateAppGitBranch,
} from "./dokploy";
import { addressFor } from "./gateway/places";
import { giveStorage, giveStorageLater } from "./storage";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ unstable_rethrow: vi.fn() }));
vi.mock("next/server", () => ({ after: vi.fn() }));
vi.mock("@/agent/lib/storage", () => ({ giveStorage: vi.fn(), giveStorageLater: vi.fn() }));
vi.mock("@/agent/lib/docker", () => ({ findTraefik: vi.fn(), listVolumeDiskUsage: vi.fn() }));
vi.mock("@/agent/lib/gateway/places", () => ({ addressFor: vi.fn() }));
vi.mock("@/agent/lib/project-settings-server", () => ({}));
vi.mock("@/agent/lib/names", () => ({ randomServiceName: (name: string) => `${name}-fixture`, randomPassword: vi.fn() }));
vi.mock("@/agent/lib/builder-auto", () => ({ autoDetectAppBuilder: vi.fn(), saveChosenAppBuilder: vi.fn() }));
vi.mock("@/agent/lib/dockerfile-detection", () => ({ resolveDefaultGitBranch: vi.fn() }));
vi.mock("@/agent/lib/dokploy", () => ({
  applicationAction: vi.fn(),
  createApplication: vi.fn(),
  ensureAutoDomain: vi.fn(),
  generateHostFor: vi.fn(),
  getApplicationSource: vi.fn(),
  listProjects: vi.fn(),
  requireServiceOwnership: vi.fn(),
  setAppAutoDeploy: vi.fn(),
  setAppGithubSource: vi.fn(),
  setAppGitSource: vi.fn(),
  updateAppGitBranch: vi.fn(),
}));

const appId = "new-app";
const repo = "https://git.example/team/service.git";
const github = {
  githubId: "installation", owner: "team", repository: "service",
  branch: "feature/api", environmentId: "environment", buildPath: "services/api",
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(createApplication).mockResolvedValue(appId);
  vi.mocked(giveStorage).mockResolvedValue("nothing");
  vi.mocked(autoDetectAppBuilder).mockResolvedValue(9090);
  vi.mocked(resolveDefaultGitBranch).mockResolvedValue({ status: "resolved", branch: "master" });
  vi.mocked(getApplicationSource).mockResolvedValue({
    gitUrl: repo, dockerImage: null, registryUrl: null, username: null, password: null,
  });
});

describe("quick deploy builder selection", () => {
  it("configures the custom repository and build root, detects before deploying, then uses EXPOSE for the domain", async () => {
    expect(await quickDeployRepoAction(` ${repo} `, " feature/api ", "environment", "services/api"))
      .toEqual({ ok: true, id: appId });
    expect(createApplication).toHaveBeenCalledWith("service-fixture", "environment");
    expect(setAppGitSource).toHaveBeenCalledWith(appId, repo, "feature/api", "services/api");
    expect(resolveDefaultGitBranch).not.toHaveBeenCalled();
    expect(autoDetectAppBuilder).toHaveBeenCalledWith(appId, true);
    expect(applicationAction).toHaveBeenCalledWith(appId, "deploy");
    expect(ensureAutoDomain).toHaveBeenCalledWith(appId, undefined, 9090, undefined);
    expect(vi.mocked(setAppGitSource).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(autoDetectAppBuilder).mock.invocationCallOrder[0]);
    expect(vi.mocked(autoDetectAppBuilder).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(applicationAction).mock.invocationCallOrder[0]);
    expect(vi.mocked(ensureAutoDomain).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(applicationAction).mock.invocationCallOrder[0]);
  });

  it("configures a GitHub provider's branch and build root before detecting and deploying", async () => {
    expect(await quickDeployGithubAction(github)).toEqual({ ok: true, id: appId });
    expect(setAppGithubSource).toHaveBeenCalledWith(appId, {
      githubId: github.githubId, owner: github.owner, repository: github.repository,
      branch: github.branch, buildPath: github.buildPath,
    });
    expect(autoDetectAppBuilder).toHaveBeenCalledWith(appId, true);
    expect(applicationAction).toHaveBeenCalledWith(appId, "deploy");
    expect(ensureAutoDomain).toHaveBeenCalledWith(appId, undefined, 9090, undefined);
    expect(vi.mocked(setAppGithubSource).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(autoDetectAppBuilder).mock.invocationCallOrder[0]);
    expect(vi.mocked(autoDetectAppBuilder).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(applicationAction).mock.invocationCallOrder[0]);
    expect(vi.mocked(ensureAutoDomain).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(applicationAction).mock.invocationCallOrder[0]);
  });

  it.each([
    ["custom Git", () => quickDeployRepoAction(repo, "main", "environment")], ["GitHub", () => quickDeployGithubAction(github)],
  ])("gives an app from %s storage before its first start, or as soon as somebody knows what it wants to keep", async (_, start) => {
    vi.mocked(giveStorage).mockResolvedValueOnce("saved");
    expect(await start()).toEqual({ ok: true, id: appId });
    expect(giveStorage).toHaveBeenCalledWith(appId);
    expect(vi.mocked(giveStorage).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(applicationAction).mock.invocationCallOrder[0]);
    expect(after).not.toHaveBeenCalled();

    vi.mocked(giveStorage).mockResolvedValueOnce("unknown").mockRejectedValueOnce(new Error("Dokploy is busy"));
    for (const nth of [1, 2]) {
      expect(await start()).toEqual({ ok: true, id: appId });
      expect(after).toHaveBeenCalledTimes(nth);
      await (vi.mocked(after).mock.calls[nth - 1][0] as () => Promise<void>)();
      expect(giveStorageLater).toHaveBeenCalledTimes(nth);
    }
    expect(giveStorageLater).toHaveBeenCalledWith(appId);
  });

  it.each([undefined, "", "   "])("resolves the default branch when the branch is omitted/blank (%s)", async (branch) => {
    await quickDeployRepoAction(repo, branch, "environment");
    expect(resolveDefaultGitBranch).toHaveBeenCalledWith(repo, undefined, expect.any(Number));
    expect(setAppGitSource).toHaveBeenCalledWith(appId, repo, "master", "/");
    const deadline = vi.mocked(resolveDefaultGitBranch).mock.calls[0][2];
    expect(autoDetectAppBuilder).toHaveBeenCalledWith(appId, true, { deadline });
    expect(vi.mocked(createApplication).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(resolveDefaultGitBranch).mock.invocationCallOrder[0]);
    expect(vi.mocked(resolveDefaultGitBranch).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(setAppGitSource).mock.invocationCallOrder[0]);
    expect(vi.mocked(setAppGitSource).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(autoDetectAppBuilder).mock.invocationCallOrder[0]);
  });

  it("keeps main and forwards the reason to Build when default-branch resolution fails", async () => {
    vi.mocked(resolveDefaultGitBranch).mockResolvedValue({ status: "failed", reason: "repository address is not public" });
    expect(await quickDeployRepoAction(repo, undefined, "environment")).toEqual({ ok: true, id: appId });
    expect(setAppGitSource).toHaveBeenCalledWith(appId, repo, "main", "/");
    expect(autoDetectAppBuilder).toHaveBeenCalledWith(appId, true, {
      deadline: vi.mocked(resolveDefaultGitBranch).mock.calls[0][2],
      defaultBranchError: "repository address is not public",
    });
    expect(applicationAction).toHaveBeenCalledWith(appId, "deploy");
  });

  it("does not resolve or probe a repository before authenticated application creation", async () => {
    vi.mocked(createApplication).mockRejectedValue(new Error("Forbidden"));
    expect(await quickDeployRepoAction(repo, undefined, "environment")).toEqual({ ok: false, error: "Forbidden" });
    expect(resolveDefaultGitBranch).not.toHaveBeenCalled();
    expect(setAppGitSource).not.toHaveBeenCalled();
    expect(autoDetectAppBuilder).not.toHaveBeenCalled();
  });

  it("uses an existing environment when none was supplied", async () => {
    vi.mocked(listProjects).mockResolvedValue([{
      projectId: "project", name: "Project", environments: [{ environmentId: "default-environment", name: "production" }],
    }]);
    await quickDeployRepoAction(repo);
    expect(createApplication).toHaveBeenCalledWith("service-fixture", "default-environment");
  });

  it.each(["custom Git", "GitHub"])("still deploys %s when detection falls back without a port", async (source) => {
    vi.mocked(autoDetectAppBuilder).mockResolvedValue(undefined);
    const result = source === "custom Git"
      ? await quickDeployRepoAction(repo, "main", "environment")
      : await quickDeployGithubAction(github);
    expect(result).toEqual({ ok: true, id: appId });
    expect(applicationAction).toHaveBeenCalledWith(appId, "deploy");
    expect(ensureAutoDomain).toHaveBeenCalledWith(appId, undefined, undefined, undefined);
  });

  describe("on a computer without an address of its own", () => {
    const local = { host: "service-fixture.localhost", https: false, certificateType: "none" as const };
    afterEach(() => vi.unstubAllEnvs());

    it("gives a new app an address of this computer, once the router is there to lead to it", async () => {
      vi.mocked(findTraefik).mockResolvedValue("router");
      vi.mocked(addressFor).mockResolvedValue({ ...local, reach: "computer" });
      await quickDeployRepoAction(repo, "main", "environment");
      expect(addressFor).toHaveBeenCalledWith("service-fixture");
      expect(ensureAutoDomain).toHaveBeenCalledWith(appId, undefined, 9090, expect.objectContaining(local));
    });

    it("takes a random one while nobody knows which are in use", async () => {
      vi.mocked(findTraefik).mockResolvedValue("router");
      vi.mocked(addressFor).mockRejectedValue(new Error("No sign-in"));
      vi.mocked(generateHostFor).mockResolvedValue({ ...local, host: "service-fixture-7k2m.localhost" });
      await quickDeployRepoAction(repo, "main", "environment");
      expect(ensureAutoDomain).toHaveBeenCalledWith(appId, undefined, 9090, { ...local, host: "service-fixture-7k2m.localhost" });
    });

    it("leaves a server with a public address to Dokploy", async () => {
      vi.stubEnv("SWITCHYARD_HOST_IP", "203.0.113.10");
      await quickDeployRepoAction(repo, "main", "environment");
      expect(findTraefik).not.toHaveBeenCalled();
      expect(ensureAutoDomain).toHaveBeenCalledWith(appId, undefined, 9090, undefined);
    });
  });

  it.each(["custom Git", "GitHub"])("does not fail a %s deployment if automatic domain creation fails", async (source) => {
    vi.mocked(ensureAutoDomain).mockRejectedValue(new Error("Domain unavailable"));
    const result = source === "custom Git"
      ? await quickDeployRepoAction(repo, "main", "environment")
      : await quickDeployGithubAction(github);
    expect(result).toEqual({ ok: true, id: appId });
    expect(applicationAction).toHaveBeenCalledOnce();
  });

  it("stops before detection and deployment if source configuration is rejected", async () => {
    vi.mocked(setAppGitSource).mockRejectedValue(new Error("Repository unavailable"));
    expect(await quickDeployRepoAction(repo, "main", "environment"))
      .toEqual({ ok: false, error: "Repository unavailable" });
    expect(autoDetectAppBuilder).not.toHaveBeenCalled();
    expect(applicationAction).not.toHaveBeenCalled();
    expect(ensureAutoDomain).not.toHaveBeenCalled();
  });

  it("preserves authentication redirects before any builder detection", async () => {
    const redirect = new Error("NEXT_REDIRECT");
    vi.mocked(createApplication).mockRejectedValue(redirect);
    vi.mocked(unstable_rethrow).mockImplementation(() => { throw redirect; });
    await expect(quickDeployGithubAction(github)).rejects.toBe(redirect);
    expect(autoDetectAppBuilder).not.toHaveBeenCalled();
    expect(applicationAction).not.toHaveBeenCalled();
  });
});

describe("builder choices and source edits", () => {
  it("checks ownership and re-detects before a lifecycle deployment", async () => {
    expect(await appLifecycleAction(appId, "deploy")).toEqual({ ok: true });
    expect(requireServiceOwnership).toHaveBeenCalledWith("application", appId);
    expect(autoDetectAppBuilder).toHaveBeenCalledWith(appId);
    expect(applicationAction).toHaveBeenCalledWith(appId, "deploy");
    expect(vi.mocked(requireServiceOwnership).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(autoDetectAppBuilder).mock.invocationCallOrder[0]);
    expect(vi.mocked(autoDetectAppBuilder).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(applicationAction).mock.invocationCallOrder[0]);
  });

  it("does not inspect a repository or deploy if lifecycle ownership is rejected", async () => {
    vi.mocked(requireServiceOwnership).mockRejectedValue(new Error("Forbidden"));
    expect(await appLifecycleAction(appId, "deploy")).toEqual({ ok: false, error: "Forbidden" });
    expect(autoDetectAppBuilder).not.toHaveBeenCalled();
    expect(applicationAction).not.toHaveBeenCalled();
  });

  it.each(["start", "stop"] as const)("does not re-detect the builder when the lifecycle action is %s", async (action) => {
    expect(await appLifecycleAction(appId, action)).toEqual({ ok: true });
    expect(applicationAction).toHaveBeenCalledWith(appId, action);
    expect(autoDetectAppBuilder).not.toHaveBeenCalled();
  });

  it("records an explicit Nixpacks choice before an optional redeploy", async () => {
    expect(await saveAppBuildTypeAction(appId, { buildType: "nixpacks" }, true)).toEqual({ ok: true });
    expect(saveChosenAppBuilder).toHaveBeenCalledWith(appId, { buildType: "nixpacks" });
    expect(applicationAction).toHaveBeenCalledWith(appId, "deploy");
    expect(vi.mocked(saveChosenAppBuilder).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(applicationAction).mock.invocationCallOrder[0]);
    expect(autoDetectAppBuilder).not.toHaveBeenCalled();
  });

  it("saves a chosen Dockerfile and context without deploying unless requested", async () => {
    const patch = { buildType: "dockerfile" as const, dockerfile: "api/Dockerfile", dockerContextPath: "api", dockerBuildStage: "release" };
    expect(await saveAppBuildTypeAction(appId, patch)).toEqual({ ok: true });
    expect(saveChosenAppBuilder).toHaveBeenCalledWith(appId, patch);
    expect(applicationAction).not.toHaveBeenCalled();
    expect(autoDetectAppBuilder).not.toHaveBeenCalled();
  });

  it("does not redeploy if saving the explicit choice fails", async () => {
    vi.mocked(saveChosenAppBuilder).mockRejectedValue(new Error("Builder unavailable"));
    expect(await saveAppBuildTypeAction(appId, { buildType: "nixpacks" }, true)).toEqual({ ok: false, error: "Builder unavailable" });
    expect(applicationAction).not.toHaveBeenCalled();
  });

  it("re-detects after changing a custom Git branch without treating the app as new", async () => {
    expect(await updateAppGitBranchAction(appId, "release")).toEqual({ ok: true });
    expect(updateAppGitBranch).toHaveBeenCalledWith(appId, "release");
    expect(autoDetectAppBuilder).toHaveBeenCalledWith(appId);
    expect(vi.mocked(updateAppGitBranch).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(autoDetectAppBuilder).mock.invocationCallOrder[0]);
    expect(applicationAction).not.toHaveBeenCalled();
  });

  it("does not detect if branch validation or ownership checks fail", async () => {
    vi.mocked(updateAppGitBranch).mockRejectedValue(new Error("Stored private details"));
    expect(await updateAppGitBranchAction(appId, "release")).toEqual({ ok: false, error: "Could not save Git branch." });
    expect(autoDetectAppBuilder).not.toHaveBeenCalled();
  });

  it("re-detects after a repository, branch, or build path edit and retains auto-deploy settings", async () => {
    const changedRepo = "https://git.example/team/other.git";
    expect(await updateGitDeployAction(appId, {
      gitUrl: changedRepo, branch: " release ", buildPath: " services/api ", watchPaths: [" api/** ", ""], autoDeploy: false,
    })).toEqual({ ok: true });
    expect(setAppGitSource).toHaveBeenCalledWith(appId, changedRepo, "release", "services/api", ["api/**"]);
    expect(autoDetectAppBuilder).toHaveBeenCalledWith(appId);
    expect(setAppAutoDeploy).toHaveBeenCalledWith(appId, false);
    expect(vi.mocked(setAppGitSource).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(autoDetectAppBuilder).mock.invocationCallOrder[0]);
    expect(vi.mocked(autoDetectAppBuilder).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(setAppAutoDeploy).mock.invocationCallOrder[0]);
    expect(applicationAction).not.toHaveBeenCalled();
  });

  it("does not re-detect when only toggling auto-deploy", async () => {
    expect(await updateGitDeployAction(appId, { autoDeploy: true })).toEqual({ ok: true });
    expect(setAppAutoDeploy).toHaveBeenCalledWith(appId, true);
    expect(setAppGitSource).not.toHaveBeenCalled();
    expect(autoDetectAppBuilder).not.toHaveBeenCalled();
  });

  it("does not mutate source or builder if the application cannot be read with ownership", async () => {
    vi.mocked(getApplicationSource).mockRejectedValue(new Error("Forbidden"));
    expect(await updateGitDeployAction(appId, { gitUrl: repo, autoDeploy: false }))
      .toEqual({ ok: false, error: "Forbidden" });
    expect(setAppGitSource).not.toHaveBeenCalled();
    expect(autoDetectAppBuilder).not.toHaveBeenCalled();
    expect(setAppAutoDeploy).not.toHaveBeenCalled();
  });
});
