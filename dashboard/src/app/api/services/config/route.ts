import { createHash } from "node:crypto";
import { unstable_rethrow } from "next/navigation";
import { serviceMutation } from "../access";
import { apiSessionFailure } from "@/lib/api-auth";
import { resolveAppPort } from "@/lib/app-port";
import { saveChosenAppBuilder } from "@/lib/builder-auto";
import { dashboardConfig, isConfigFileName, parseConfigFile, type RepoConfig } from "@/lib/config-as-code";
import { configPlan, type LiveConfig } from "@/lib/config-as-code-plan";
import {
  applicationScope, checkServiceDetail, primaryApplicationDomain, request, updateApplication,
  type ApplicationPatch, type RawApplicationDetail,
} from "@/lib/dokploy";
import { exclusive } from "@/lib/metadata-file";
import { json } from "@/lib/platform/api";
import { ServiceCronConflict } from "@/lib/service-cron";
import { saveServiceCron, serviceCronSettings } from "@/lib/service-cron-server";

export const runtime = "nodejs";

type Details = RawApplicationDetail & {
  applicationId: string;
  herokuVersion?: string;
  railpackVersion?: string;
};

async function snapshot(app: Details, scope: ReturnType<typeof applicationScope>): Promise<LiveConfig> {
  let cronSchedule: string | null = null;
  let cronIssue: string | undefined;
  let cronCommandChanged = false;
  try {
    const cron = await serviceCronSettings(app.applicationId, app.command ?? null);
    cronSchedule = cron.cronSchedule;
    cronCommandChanged = Boolean(cronSchedule && cron.commandChanged);
    if (cron.paused) cronIssue = "Resume or remove the paused service cron in Schedules first.";
  } catch (error) {
    if (!(error instanceof ServiceCronConflict)) throw error;
    cronIssue = error.message;
  }
  const config = dashboardConfig({ ...app, cronSchedule });
  const port = resolveAppPort({
    port: primaryApplicationDomain(app)?.port,
    env: app.env,
    image: app.sourceType === "docker" ? app.dockerImage : null,
  });
  const sourceType = app.sourceType ?? null;
  const customProbe = Boolean(app.healthCheckSwarm?.Test?.length && !config.deploy?.healthcheckPath);
  const version = createHash("sha256").update(JSON.stringify([
    app.applicationId, scope, sourceType, config, port, customProbe, cronIssue, cronCommandChanged, app.buildType,
    app.dockerfile, app.dockerContextPath, app.dockerBuildStage, app.healthCheckSwarm, app.restartPolicySwarm,
  ])).digest("hex");
  return { config, version, sourceType, port, customProbe, cronIssue, cronCommandChanged };
}

async function applyConfig(app: Details, live: LiveConfig, next: RepoConfig) {
  const { apply, cron, error } = configPlan(live, next);
  if (error) return json({ error }, 400);
  if (!apply.size) return json({ error: "No supported changes to apply." }, 400);
  const id = app.applicationId;
  const { build, deploy } = next;
  // Pass a closed set of settings only, never the file or client-provided patches.
  const patch: ApplicationPatch & { watchPaths?: string[] } = {};
  if (apply.has("build.watchPatterns")) patch.watchPaths = build?.watchPatterns;
  if (apply.has("deploy.startCommand")) patch.command = deploy?.startCommand || null;
  if (apply.has("deploy.numReplicas")) patch.replicas = deploy?.numReplicas;
  if (apply.has("deploy.restartPolicyType") || apply.has("deploy.restartPolicyMaxRetries")) {
    const policy = { ...app.restartPolicySwarm };
    if (deploy?.restartPolicyType) {
      policy.Condition = ({ ALWAYS: "any", NEVER: "none", ON_FAILURE: "on-failure" } as const)[deploy.restartPolicyType];
    }
    if (deploy?.restartPolicyMaxRetries !== undefined) policy.MaxAttempts = deploy.restartPolicyMaxRetries;
    patch.restartPolicySwarm = policy;
  }
  if (apply.has("deploy.healthcheckPath") || apply.has("deploy.healthcheckTimeout")) {
    const probe = { ...app.healthCheckSwarm };
    if (apply.has("deploy.healthcheckPath")) {
      // Exec form keeps the path out of shell interpolation. The host and port are server-derived.
      probe.Test = ["CMD", "curl", "-fsS", "-o", "/dev/null", `http://127.0.0.1:${live.port}${deploy?.healthcheckPath}`];
    }
    if (deploy?.healthcheckTimeout !== undefined) probe.Timeout = deploy.healthcheckTimeout * 1e9;
    patch.healthCheckSwarm = probe;
  }

  try {
    if (apply.has("build.builder") || apply.has("build.dockerfilePath")) {
      const builder = build?.builder ?? "DOCKERFILE";
      await saveChosenAppBuilder(id, {
        buildType: ({ DOCKERFILE: "dockerfile", NIXPACKS: "nixpacks", RAILPACK: "railpack" } as const)[builder],
        dockerfile: (apply.has("build.dockerfilePath") && build?.dockerfilePath) || app.dockerfile || "Dockerfile",
        dockerContextPath: app.dockerContextPath, dockerBuildStage: app.dockerBuildStage,
        herokuVersion: app.herokuVersion, railpackVersion: app.railpackVersion,
      });
    }
    if (Object.keys(patch).length) await updateApplication(id, patch);
    if (cron) await saveServiceCron(id, cron.schedule, cron.command, live.config.deploy?.cronSchedule ?? null);
    return json({ applied: [...apply] });
  } catch (failure) {
    const denied = apiSessionFailure(failure);
    if (denied) return denied;
    unstable_rethrow(failure);
    // Separate Dokploy mutations cannot be rolled back atomically. Do not echo RPC bodies.
    return json({ error: "Some settings may have been saved. Refresh the live settings and review the diff before retrying." }, 503);
  }
}

export async function POST(req: Request) {
  return serviceMutation(req, async ({ applicationId, action, file, text, version }, principal) => {
    if (typeof applicationId !== "string" || (action !== "read" && action !== "apply")) {
      return json({ error: "Choose an application and a config action." }, 400);
    }
    const scope = applicationScope(principal.tree, applicationId);
    let next: RepoConfig | undefined;
    if (action === "apply") {
      if (!isConfigFileName(file) || typeof text !== "string" || typeof version !== "string") {
        return json({ error: "Choose a config file and review the diff first." }, 400);
      }
      const parsed = parseConfigFile(file, text);
      if (parsed.errors.length) return json({ error: "Fix the invalid config before applying." }, 400);
      next = parsed.config;
    }
    return exclusive(`config:${applicationId}`, async () => {
      const app = await request<Details>(`application.one?applicationId=${encodeURIComponent(applicationId)}`);
      checkServiceDetail("application", applicationId, scope, app);
      if (app.applicationId !== applicationId) return json({ error: "Application unavailable." }, 403);
      const live = await snapshot(app, scope);
      if (!next) return json(live);
      if (live.version !== version) {
        return json({ error: "Settings changed. Refresh the live settings and review the new diff." }, 409);
      }
      return applyConfig(app, live, next);
    });
  });
}
