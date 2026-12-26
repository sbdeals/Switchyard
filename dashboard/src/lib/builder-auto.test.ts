import { beforeEach, describe, expect, it, vi } from "vitest";
import { autoDetectAppBuilder, saveChosenAppBuilder } from "./builder-auto";
import { detectDockerfile } from "./dockerfile-detection";
import { request, requireServiceOwnership, saveAppBuildType } from "./dokploy";
import { readBuilderSelection, rememberBuilderFailure, writeBuilderSelection } from "./builder-selection-store";
import { isAutomaticBuilder, type BuilderSelection } from "./builder-selection";
import { unstable_rethrow } from "next/navigation";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ unstable_rethrow: vi.fn() }));
vi.mock("./dockerfile-detection", () => ({ detectDockerfile: vi.fn() }));
vi.mock("./dokploy", () => ({ request: vi.fn(), requireServiceOwnership: vi.fn(), saveAppBuildType: vi.fn() }));
vi.mock("./builder-selection-store", () => ({
  readBuilderSelection: vi.fn(), writeBuilderSelection: vi.fn(), rememberBuilderFailure: vi.fn(),
  withBuilderLock: async (_id: string, work: () => Promise<unknown>) => work(),
}));

const initial = { sourceType: "git", customGitUrl: "https://git.example/repo.git", customGitBranch: "main", customGitBuildPath: "/", buildType: "nixpacks" };
const found = { status: "found" as const, dockerfile: "Dockerfile", dockerContextPath: ".", exposedPort: 9090 };
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(request).mockResolvedValue(initial);
  vi.mocked(detectDockerfile).mockResolvedValue(found);
});

describe("automatic builder selection", () => {
  it("saves the detected builder before returning the exposed port", async () => {
    expect(await autoDetectAppBuilder("app", true)).toBe(9090);
    expect(detectDockerfile).toHaveBeenCalledWith({ url: initial.customGitUrl, branch: "main", buildPath: "/" });
    expect(saveAppBuildType).toHaveBeenCalledWith("app", {
      buildType: "dockerfile", dockerfile: "Dockerfile", dockerContextPath: ".", dockerBuildStage: null,
    });
    expect(writeBuilderSelection).toHaveBeenCalledWith("app", expect.objectContaining({ mode: "auto", buildType: "dockerfile", status: "found" }));
    expect(vi.mocked(writeBuilderSelection).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(saveAppBuildType).mock.invocationCallOrder[0]);
  });

  it("detects the branch saved in the Git provider using the remaining shared budget", async () => {
    const deadline = Date.now() + 5000;
    vi.mocked(request).mockResolvedValue({ ...initial, customGitBranch: "master" });
    expect(await autoDetectAppBuilder("app", true, { deadline })).toBe(9090);
    expect(detectDockerfile).toHaveBeenCalledWith({ url: initial.customGitUrl, branch: "master", buildPath: "/" }, undefined, deadline);
  });

  it("records default-branch failure separately even when fallback main has a Dockerfile", async () => {
    const defaultBranchError = "default branch could not be resolved";
    expect(await autoDetectAppBuilder("app", true, { defaultBranchError })).toBe(9090);
    expect(writeBuilderSelection).toHaveBeenCalledWith("app", expect.objectContaining({
      mode: "auto", buildType: "dockerfile", status: "found", defaultBranchError,
    }));
  });

  it("keeps the default-branch failure visible when builder settings cannot be read", async () => {
    vi.mocked(request).mockRejectedValue(new Error("backend unavailable"));
    await autoDetectAppBuilder("app", true, { defaultBranchError: "timed out after 8 seconds" });
    expect(writeBuilderSelection).toHaveBeenCalledWith("app", expect.objectContaining({
      status: "failed", defaultBranchError: "timed out after 8 seconds",
    }));
  });

  it.each([
    ["a redeploy", {}, true],
    ["a build-path change", { customGitBuildPath: "/api" }, true],
    ["a branch change", { customGitBranch: "master" }, false],
    ["a repository change", { customGitUrl: "https://git.example/other.git" }, false],
  ])("retains the fallback note only for the same repository/branch after %s", async (_label, sourcePatch, retained) => {
    const defaultBranchError = "default branch could not be resolved";
    await autoDetectAppBuilder("app", true, { defaultBranchError });
    const selection = vi.mocked(writeBuilderSelection).mock.calls[0][1];
    expect(selection.defaultBranchSource).toMatch(/^[a-f0-9]{64}$/);
    vi.mocked(readBuilderSelection).mockResolvedValue(selection);
    vi.mocked(request).mockResolvedValue({ ...initial, ...selection, ...sourcePatch });
    await autoDetectAppBuilder("app");
    const next = vi.mocked(writeBuilderSelection).mock.lastCall![1];
    expect(next.defaultBranchError).toBe(retained ? defaultBranchError : undefined);
    expect(next.defaultBranchSource).toBe(retained ? selection.defaultBranchSource : undefined);
  });

  it("retains an existing fallback note if a redeploy cannot read provider settings", async () => {
    await autoDetectAppBuilder("app", true, { defaultBranchError: "repository request failed" });
    const selection = vi.mocked(writeBuilderSelection).mock.calls[0][1];
    vi.mocked(readBuilderSelection).mockResolvedValue(selection);
    vi.mocked(request).mockRejectedValue(new Error("backend unavailable"));
    await autoDetectAppBuilder("app");
    expect(writeBuilderSelection).toHaveBeenLastCalledWith("app", expect.objectContaining({
      defaultBranchError: selection.defaultBranchError, defaultBranchSource: selection.defaultBranchSource,
    }));
  });

  it("uses GitHub provider branch and buildPath", async () => {
    vi.mocked(request).mockResolvedValue({ sourceType: "github", github: { githubUrl: null }, owner: "team", repository: "app", branch: "feature/api", buildPath: "services/api", buildType: "nixpacks" });
    await autoDetectAppBuilder("app", true);
    expect(detectDockerfile).toHaveBeenCalledWith({ url: "https://github.com/team/app.git", branch: "feature/api", buildPath: "services/api" });
  });

  it.each([
    ["a new app", undefined],
    ["an app with the path from the repository root", { dockerfile: "services/api/Dockerfile", dockerContextPath: "services/api" }],
  ])("saves the Dockerfile relative to the build path for %s", async (_label, saved) => {
    // Dokploy joins both: <repository>/<build path>/<dockerfile>. The context stays <repository>/<context>.
    if (saved) vi.mocked(readBuilderSelection).mockResolvedValue({ mode: "auto", buildType: "dockerfile", ...saved });
    vi.mocked(request).mockResolvedValue({ ...initial, customGitBuildPath: "/services/api", ...(saved && { buildType: "dockerfile", ...saved }) });
    vi.mocked(detectDockerfile).mockResolvedValue({ ...found, dockerfile: "services/api/Dockerfile", dockerContextPath: "services/api" });
    expect(await autoDetectAppBuilder("app", !saved)).toBe(9090);
    const builder = { buildType: "dockerfile", dockerfile: "Dockerfile", dockerContextPath: "services/api", dockerBuildStage: null };
    expect(saveAppBuildType).toHaveBeenCalledWith("app", builder);
    expect(writeBuilderSelection).toHaveBeenCalledWith("app", expect.objectContaining(builder));
  });

  it("uses the actual Enterprise provider host, never a same-named github.com repo", async () => {
    vi.mocked(request).mockResolvedValue({ sourceType: "github", github: { githubUrl: "git.example:8443/" }, owner: "team", repository: "app", branch: "main", buildType: "nixpacks" });
    await autoDetectAppBuilder("app", true);
    expect(detectDockerfile).toHaveBeenCalledWith({ url: "https://git.example:8443/team/app.git", branch: "main", buildPath: undefined });
  });

  it("falls back when provider host metadata is missing", async () => {
    vi.mocked(request).mockResolvedValue({ sourceType: "github", owner: "team", repository: "app", branch: "main", buildType: "nixpacks" });
    await autoDetectAppBuilder("app", true);
    expect(detectDockerfile).not.toHaveBeenCalled();
    expect(writeBuilderSelection).toHaveBeenCalledWith("app", expect.objectContaining({ status: "failed" }));
  });

  it("uses Nixpacks when the configured build root has no Dockerfile", async () => {
    vi.mocked(detectDockerfile).mockResolvedValue({ status: "absent" });
    expect(await autoDetectAppBuilder("app", true)).toBeUndefined();
    expect(saveAppBuildType).toHaveBeenCalledWith("app", { buildType: "nixpacks" });
  });

  it("records a detection failure without changing the current default", async () => {
    vi.mocked(detectDockerfile).mockResolvedValue({ status: "failed", reason: "Request timed out." });
    await autoDetectAppBuilder("app", true);
    expect(saveAppBuildType).not.toHaveBeenCalled();
    expect(writeBuilderSelection).toHaveBeenCalledWith("app", expect.objectContaining({ mode: "auto", buildType: "nixpacks", status: "failed", reason: "Request timed out." }));
  });

  it("re-detects automatic settings and resets to Nixpacks if the Dockerfile was removed", async () => {
    const previous: BuilderSelection = { mode: "auto", buildType: "dockerfile", dockerfile: "Dockerfile", dockerContextPath: "." };
    vi.mocked(readBuilderSelection).mockResolvedValue(previous);
    vi.mocked(request).mockResolvedValue({ ...initial, ...previous });
    vi.mocked(detectDockerfile).mockResolvedValue({ status: "absent" });
    await autoDetectAppBuilder("app");
    expect(saveAppBuildType).toHaveBeenCalledWith("app", { buildType: "nixpacks" });
  });

  it("never overwrites explicit Nixpacks, even for a new app", async () => {
    vi.mocked(readBuilderSelection).mockResolvedValue({ mode: "chosen", buildType: "nixpacks" });
    await autoDetectAppBuilder("app", true);
    expect(detectDockerfile).not.toHaveBeenCalled();
    expect(saveAppBuildType).not.toHaveBeenCalled();
  });

  it("preserves legacy apps when provenance is unavailable", async () => {
    await autoDetectAppBuilder("app");
    expect(request).not.toHaveBeenCalled();
    expect(detectDockerfile).not.toHaveBeenCalled();
  });

  it("preserves builder settings changed outside the dashboard", async () => {
    vi.mocked(readBuilderSelection).mockResolvedValue({ mode: "auto", buildType: "nixpacks" });
    vi.mocked(request).mockResolvedValue({ ...initial, buildType: "railpack" });
    await autoDetectAppBuilder("app");
    expect(detectDockerfile).not.toHaveBeenCalled();
  });

  it("discards a result if the source changes during detection", async () => {
    vi.mocked(request).mockResolvedValueOnce(initial).mockResolvedValueOnce({ ...initial, customGitBranch: "other" });
    await autoDetectAppBuilder("app", true);
    expect(saveAppBuildType).not.toHaveBeenCalled();
    expect(writeBuilderSelection).not.toHaveBeenCalled();
  });

  it("discards a result if another process records a choice during detection", async () => {
    vi.mocked(readBuilderSelection).mockResolvedValueOnce(undefined).mockResolvedValueOnce({ mode: "chosen", buildType: "nixpacks" });
    await autoDetectAppBuilder("app", true);
    expect(saveAppBuildType).not.toHaveBeenCalled();
  });

  it("preserves settings and shows a failure if provenance cannot be saved", async () => {
    vi.mocked(writeBuilderSelection).mockRejectedValue(new Error("read-only"));
    await expect(autoDetectAppBuilder("app", true)).resolves.toBeUndefined();
    expect(saveAppBuildType).not.toHaveBeenCalled();
    expect(rememberBuilderFailure).toHaveBeenCalledWith("app", expect.objectContaining({ status: "failed", buildType: "nixpacks" }));
  });

  it("continues after an unexpected detector exception without exposing its details", async () => {
    vi.mocked(detectDockerfile).mockRejectedValue(new Error("token=private-value"));
    await expect(autoDetectAppBuilder("app", true)).resolves.toBeUndefined();
    expect(writeBuilderSelection).toHaveBeenCalledWith("app", expect.objectContaining({ status: "failed", reason: "Could not inspect or configure the repository builder." }));
    expect(saveAppBuildType).not.toHaveBeenCalled();
  });

  it("continues with the existing builder if Dokploy rejects the automatic builder save", async () => {
    vi.mocked(saveAppBuildType).mockRejectedValue(new Error("backend validation"));
    await expect(autoDetectAppBuilder("app", true)).resolves.toBeUndefined();
    expect(writeBuilderSelection).toHaveBeenLastCalledWith("app", expect.objectContaining({ status: "failed", buildType: "nixpacks" }));
  });

  it("retains automatic Dockerfile provenance when the initial settings lookup fails", async () => {
    const previous: BuilderSelection = { mode: "auto", buildType: "dockerfile", dockerfile: "api/Dockerfile", dockerContextPath: "api" };
    vi.mocked(readBuilderSelection).mockResolvedValue(previous);
    vi.mocked(request).mockRejectedValue(new Error("backend unavailable"));
    await expect(autoDetectAppBuilder("app")).resolves.toBeUndefined();
    expect(writeBuilderSelection).toHaveBeenLastCalledWith("app", expect.objectContaining({ ...previous, status: "failed" }));
    expect(saveAppBuildType).not.toHaveBeenCalled();
  });

  it("preserves authentication redirects", async () => {
    const redirect = new Error("NEXT_REDIRECT");
    vi.mocked(request).mockRejectedValue(redirect);
    vi.mocked(unstable_rethrow).mockImplementation(() => { throw redirect; });
    await expect(autoDetectAppBuilder("app", true)).rejects.toBe(redirect);
    expect(writeBuilderSelection).not.toHaveBeenCalled();
  });
});

describe("chosen builder", () => {
  it("records explicit choice, including the unchanged Nixpacks default", async () => {
    await saveChosenAppBuilder("app", { buildType: "nixpacks" });
    expect(requireServiceOwnership).toHaveBeenCalledWith("application", "app");
    expect(writeBuilderSelection).toHaveBeenCalledWith("app", { mode: "chosen", buildType: "nixpacks" });
    expect(saveAppBuildType).toHaveBeenCalledWith("app", { buildType: "nixpacks" });
  });
  it("requires ownership before recording or saving a choice", async () => {
    vi.mocked(requireServiceOwnership).mockRejectedValue(new Error("unauthorized"));
    await expect(saveChosenAppBuilder("other", { buildType: "nixpacks" })).rejects.toThrow("unauthorized");
    expect(writeBuilderSelection).not.toHaveBeenCalled();
    expect(saveAppBuildType).not.toHaveBeenCalled();
  });
  it("fails closed if a choice cannot be persisted", async () => {
    vi.mocked(writeBuilderSelection).mockRejectedValue(new Error("read-only"));
    await expect(saveChosenAppBuilder("app", { buildType: "nixpacks" })).rejects.toThrow("read-only");
    expect(saveAppBuildType).not.toHaveBeenCalled();
  });
  it("treats changed Dockerfile paths or build stages as explicit changes", () => {
    const auto: BuilderSelection = { mode: "auto", buildType: "dockerfile", dockerfile: "api/Dockerfile", dockerContextPath: "api" };
    expect(isAutomaticBuilder(auto, auto)).toBe(true);
    expect(isAutomaticBuilder(auto, { ...auto, dockerfile: "other" })).toBe(false);
    expect(isAutomaticBuilder(auto, { ...auto, dockerContextPath: "." })).toBe(false);
    expect(isAutomaticBuilder(auto, { ...auto, dockerBuildStage: "debug" })).toBe(false);
  });
});
