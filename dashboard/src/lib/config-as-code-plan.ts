import { diffConfig, type ConfigChange, type RepoConfig } from "./config-as-code";
import { isGitSource } from "./deploy-triggers";
import { serviceCronError } from "./service-cron";

export type LiveConfig = {
  config: RepoConfig;
  sourceType: string | null;
  version: string;
  port: number;
  customProbe: boolean;
  cronIssue?: string;
  cronCommandChanged?: boolean;
};

export type PlannedChange = ConfigChange & { skipped?: string };

/** Use the same field decisions in the preview and when rebuilding the plan server-side. */
export function configPlan(live: LiveConfig, next: RepoConfig) {
  const builder = next.build?.builder ?? live.config.build?.builder;
  function skip(path: string): string | undefined {
    switch (path) {
      case "build.buildCommand":
      case "deploy.preDeployCommand":
        return "Define this command in your build or deploy scripts.";
      case "build.watchPatterns":
        if (!isGitSource(live.sourceType)) return "Requires a Git source.";
        break;
      case "build.dockerfilePath":
        if (builder !== "DOCKERFILE") return "Requires the Dockerfile builder.";
        // A Docker image app can't switch builders, even when the file sets one.
        if (live.sourceType === "docker") return "This service uses a prebuilt image.";
        break;
      case "build.builder":
        if (live.sourceType === "docker") return "This service uses a prebuilt image.";
        break;
      case "deploy.healthcheckPath":
        if (live.customProbe) return "Clear the custom health command in Deploy before replacing it.";
        break;
    }
  }
  const changes: PlannedChange[] = diffConfig(live.config, next).map(change => ({
    ...change, skipped: skip(change.path),
  }));
  const apply = new Set(changes.filter(item => !item.skipped).map(item => item.path));
  const schedule = next.deploy?.cronSchedule ?? live.config.deploy?.cronSchedule;
  const command = next.deploy?.startCommand ?? live.config.deploy?.startCommand ?? null;
  const syncCron = !!schedule && (apply.has("deploy.cronSchedule") || apply.has("deploy.startCommand"));
  const error = syncCron ? live.cronIssue ?? serviceCronError(schedule, command) : null;
  return { changes, apply, error, cron: syncCron ? { schedule, command } : null };
}
