import type { BuildType } from "./dokploy";

export interface BuilderSelection {
  mode: "auto" | "chosen";
  buildType: BuildType;
  status?: "found" | "absent" | "failed";
  reason?: string;
  /** Omitted branch resolution failed; the Git provider was configured with main. */
  defaultBranchError?: string;
  /** Hash of the source type, repository and branch associated with that failure. */
  defaultBranchSource?: string;
  dockerfile?: string;
  dockerContextPath?: string | null;
  dockerBuildStage?: string | null;
}

export interface BuilderConfiguration {
  buildType?: BuildType | null;
  dockerfile?: string | null;
  dockerContextPath?: string | null;
  dockerBuildStage?: string | null;
}

/** Missing provenance means an existing setting may have been chosen elsewhere. */
export function isAutomaticBuilder(selection: BuilderSelection | undefined, current: BuilderConfiguration): boolean {
  return selection?.mode === "auto" && selection.buildType === (current.buildType ?? "nixpacks") &&
    (selection.buildType !== "dockerfile" || (
      (selection.dockerfile ?? "Dockerfile") === (current.dockerfile ?? "Dockerfile") &&
      (selection.dockerContextPath ?? null) === (current.dockerContextPath ?? null) &&
      (selection.dockerBuildStage ?? null) === (current.dockerBuildStage ?? null)
    ));
}
