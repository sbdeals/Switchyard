import type { Application, BuildType } from "./dokploy";
import { redactErrorMessage } from "./error-redaction";

/** Client-safe labels: importing Dokploy's runtime values would pull in server code. */
export const BUILD_TYPE_LABELS: Record<BuildType, string> = {
  nixpacks: "Nixpacks",
  dockerfile: "Dockerfile",
  railpack: "Railpack",
  static: "Static site",
  heroku_buildpacks: "Heroku buildpacks",
  paketo_buildpacks: "Paketo buildpacks",
};

type BuilderDisplayApp = Pick<Application, "buildType" | "builderSelection">;

/** Missing or stale provenance must not imply that a user's builder is automatic. */
export function hasAutomaticBuilder(app: BuilderDisplayApp): boolean {
  return app.builderSelection?.mode === "auto" &&
    app.builderSelection.buildType === app.buildType;
}

export function getBuilderLabel(app: BuilderDisplayApp): string {
  if (!app.buildType) return "—";
  const label = BUILD_TYPE_LABELS[app.buildType];
  if (!hasAutomaticBuilder(app)) return `${label} (chosen)`;

  const selection = app.builderSelection!;
  const provenance = app.buildType === "dockerfile" && selection.status === "found"
    ? "auto-detected"
    : "auto";
  const safeReason = (reason: string | undefined) => redactErrorMessage(reason, "unknown error")
    .replace(/\s+/g, " ").trim().slice(0, 240);
  let result = `${label} (${provenance})`;
  if (selection.status === "failed") result += ` - Dockerfile detection failed: ${safeReason(selection.reason)}`;
  if (selection.defaultBranchError) result += ` - Default branch resolution failed: ${safeReason(selection.defaultBranchError)}; using main.`;
  return result;
}
