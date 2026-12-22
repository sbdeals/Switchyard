import "server-only";
import { createHash } from "node:crypto";
import { unstable_rethrow } from "next/navigation";
import { detectDockerfile } from "./dockerfile-detection";
import { isAutomaticBuilder, type BuilderConfiguration, type BuilderSelection } from "./builder-selection";
import { readBuilderSelection, rememberBuilderFailure, withBuilderLock, writeBuilderSelection } from "./builder-selection-store";
import { request, requireServiceOwnership, saveAppBuildType, type BuildTypePatch } from "./dokploy";

interface BuildSource extends BuilderConfiguration {
  sourceType?: string | null;
  customGitUrl?: string | null;
  customGitBranch?: string | null;
  customGitBuildPath?: string | null;
  owner?: string | null;
  repository?: string | null;
  branch?: string | null;
  buildPath?: string | null;
  github?: { githubUrl?: string | null } | null;
}

function sourceInput(app: BuildSource) {
  if (app.sourceType === "github" && app.owner && app.repository) {
    // application.one includes the safe provider relation. An unknown provider
    // host must not be confused with a same-named public repository on GitHub.
    if (!app.github) throw new Error("GitHub provider metadata is unavailable.");
    const configured = app.github.githubUrl?.trim() || "https://github.com";
    const provider = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(configured) ? configured : `https://${configured}`);
    if (provider.protocol !== "https:" || provider.username || provider.password) throw new Error("Invalid GitHub provider URL.");
    provider.hostname = provider.hostname.replace(/\.+$/, "");
    return { url: `${provider.origin}/${encodeURIComponent(app.owner)}/${encodeURIComponent(app.repository)}.git`, branch: app.branch, buildPath: app.buildPath };
  }
  if (app.sourceType === "git" && app.customGitUrl) {
    return { url: app.customGitUrl, branch: app.customGitBranch, buildPath: app.customGitBuildPath };
  }
  return undefined;
}

/** Only new apps and settings we previously selected automatically are eligible. */
export async function autoDetectAppBuilder(
  id: string,
  fresh = false,
  options: { deadline?: number; defaultBranchError?: string } = {},
): Promise<number | undefined> {
  return withBuilderLock(id, async () => {
    let current: BuildSource | undefined;
    let previous: BuilderSelection | undefined;
    let branchNote: Pick<BuilderSelection, "defaultBranchError" | "defaultBranchSource"> =
      options.defaultBranchError ? { defaultBranchError: options.defaultBranchError } : {};
    try {
      previous = await readBuilderSelection(id);
      if (previous?.mode === "chosen" || (!fresh && previous?.mode !== "auto")) return;
      if (!fresh && !options.defaultBranchError && previous?.defaultBranchError) {
        branchNote = { defaultBranchError: previous.defaultBranchError, defaultBranchSource: previous.defaultBranchSource };
      }
      const path = `application.one?applicationId=${encodeURIComponent(id)}`;
      current = await request<BuildSource>(path);
      if (previous ? !isAutomaticBuilder(previous, current) : current.buildType && current.buildType !== "nixpacks") return;
      const source = sourceInput(current);
      if (!source) return;
      // Keep the fallback explanation through redeploys/build-path edits, but
      // clear it for a different repository or branch. Store no repository URL.
      const branchSource = createHash("sha256").update(JSON.stringify([current.sourceType, source.url, source.branch])).digest("hex");
      branchNote = options.defaultBranchError
        ? { defaultBranchError: options.defaultBranchError, defaultBranchSource: branchSource }
        : !fresh && previous?.defaultBranchError && previous.defaultBranchSource === branchSource
          ? { defaultBranchError: previous.defaultBranchError, defaultBranchSource: branchSource }
          : {};
      const result = options.deadline === undefined
        ? await detectDockerfile(source)
        : await detectDockerfile(source, undefined, options.deadline);
      // Source/builder edits from another request/client must win, even while the
      // bounded network probe is running. Never save a result for a stale source.
      const latest = await request<BuildSource>(path);
      if (JSON.stringify(sourceInput(latest)) !== JSON.stringify(source) ||
          JSON.stringify(await readBuilderSelection(id)) !== JSON.stringify(previous) ||
          !isAutomaticBuilder({
            mode: "auto", buildType: current.buildType ?? "nixpacks",
            dockerfile: current.dockerfile ?? undefined,
            dockerContextPath: current.dockerContextPath, dockerBuildStage: current.dockerBuildStage,
          }, latest)) return;

      // Dokploy looks for the Dockerfile inside the build path, but reads the
      // context path from the repository root.
      const patch: BuildTypePatch | undefined = result.status === "found"
        ? { buildType: "dockerfile", dockerfile: "Dockerfile", dockerContextPath: result.dockerContextPath, dockerBuildStage: null }
        : result.status === "absent" ? { buildType: "nixpacks" } : undefined;
      const selection: BuilderSelection = {
        mode: "auto",
        buildType: patch?.buildType ?? current.buildType ?? "nixpacks",
        ...(patch?.buildType === "dockerfile" ? {
          dockerfile: patch.dockerfile, dockerContextPath: patch.dockerContextPath, dockerBuildStage: null,
        } : {
          dockerfile: current.dockerfile ?? undefined,
          dockerContextPath: current.dockerContextPath,
          dockerBuildStage: current.dockerBuildStage,
        }),
        status: result.status,
        ...branchNote,
        ...(result.status === "failed" ? { reason: result.reason } : {}),
      };
      // Write provenance before changing Dokploy. On a partial failure, a mismatch
      // is conservatively treated as chosen on the next attempt.
      try {
        await writeBuilderSelection(id, selection);
      } catch {
        // A read-only dashboard must not prevent the user's repository deploying.
        rememberBuilderFailure(id, {
          mode: "auto", buildType: current.buildType ?? "nixpacks",
          dockerfile: current.dockerfile ?? undefined, dockerContextPath: current.dockerContextPath,
          dockerBuildStage: current.dockerBuildStage, status: "failed",
          reason: "Builder detection state could not be saved.",
          ...branchNote,
        });
        return;
      }
      if (patch) await saveAppBuildType(id, patch);
      return result.status === "found" ? result.exposedPort : undefined;
    } catch (error) {
      // Authentication redirects remain control flow. Other probe/setup errors
      // must not prevent an otherwise valid repository from being deployed.
      unstable_rethrow(error);
      if ((await readBuilderSelection(id))?.mode === "chosen") return;
      const failure: BuilderSelection = {
        mode: "auto", buildType: current?.buildType ?? previous?.buildType ?? "nixpacks",
        dockerfile: current?.dockerfile ?? previous?.dockerfile,
        dockerContextPath: current?.dockerContextPath ?? previous?.dockerContextPath,
        dockerBuildStage: current?.dockerBuildStage ?? previous?.dockerBuildStage, status: "failed",
        reason: "Could not inspect or configure the repository builder.",
        ...branchNote,
      };
      try { await writeBuilderSelection(id, failure); }
      catch { rememberBuilderFailure(id, failure); }
      return;
    }
  });
}

export async function saveChosenAppBuilder(id: string, patch: BuildTypePatch): Promise<void> {
  await requireServiceOwnership("application", id);
  await withBuilderLock(id, async () => {
    // If durable choice recording fails, don't leave an old auto marker behind
    // and then change the builder: a later source edit could override the choice.
    await writeBuilderSelection(id, { mode: "chosen", buildType: patch.buildType });
    await saveAppBuildType(id, patch);
  });
}
