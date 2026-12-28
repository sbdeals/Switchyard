import type { AppDeployment, Application, Service, ServiceRuntime, ServiceStatus } from "@/agent/lib/dokploy";
import type { ServiceLifecycleAction } from "@/agent/lib/service-lifecycle";
import { newestDeployment } from "@/agent/lib/deployment-commit";
import { ENGINE_META } from "@/agent/lib/engines";

/** Brand accent for applications (databases use their engine accent). */
export const APP_ACCENT = "var(--color-brand)";
export const COMPOSE_ACCENT = "var(--color-teal)";

export function serviceAccent(s: Service): string {
  if (s.kind === "database") return ENGINE_META[s.engine].accent;
  if (s.kind === "compose") return COMPOSE_ACCENT;
  return APP_ACCENT;
}

/** Human label, e.g. "PostgreSQL" or "Docker image". */
export function serviceLabel(s: Service): string {
  if (s.kind === "database") return ENGINE_META[s.engine].label;
  if (s.kind === "compose") return "Compose";
  switch (s.sourceType) {
    case "docker":
      return "Docker image";
    case "github":
    case "gitlab":
    case "bitbucket":
    case "gitea":
    case "git":
      return "Git app";
    default:
      return "Application";
  }
}

/** Where the code of an app comes from, in words. */
export function sourceLabel({ sourceType }: Pick<Application, "sourceType">): string {
  switch (sourceType) {
    case "docker": return "Docker image";
    case "drop": return "An uploaded folder";
    case "git": return "Git repository";
    case "github": return "GitHub";
    case "gitlab": return "GitLab";
    case "bitbucket": return "Bitbucket";
    case "gitea": return "Gitea";
    default: return "—";
  }
}

/** Secondary line under the name (image tag, or label). */
export function serviceSubtitle(s: Service): string {
  return s.dockerImage ?? serviceLabel(s);
}

/** Shared shape for status/runtime display metadata. */
export interface StatusDisplay {
  label: string;
  color: string;
  soft: string;
  pulse?: boolean;
  /** Non-nominal — surfaces render a visible text badge, not just a dot. */
  attention?: boolean;
  /** Extra context, e.g. "3/13 containers running". */
  detail?: string;
}

/** Display metadata for each lifecycle status (shared by badge and canvas). */
export const STATUS_META: Record<string, StatusDisplay> = {
  done: { label: "Running", color: "var(--color-ok)", soft: "var(--color-ok-soft)" },
  running: {
    label: "Deploying",
    color: "var(--color-warn)",
    soft: "var(--color-warn-soft)",
    pulse: true,
  },
  error: {
    label: "Error",
    color: "var(--color-danger)",
    soft: "var(--color-danger-soft)",
    attention: true,
  },
  idle: { label: "Idle", color: "var(--color-idle)", soft: "var(--color-idle-soft)" },
};

/** Display metadata for engine truth (see Service.runtime). */
export const RUNTIME_META: Record<ServiceRuntime["health"], StatusDisplay> = {
  running: { label: "Running", color: "var(--color-ok)", soft: "var(--color-ok-soft)" },
  degraded: {
    label: "Degraded",
    color: "var(--color-warn)",
    soft: "var(--color-warn-soft)",
    attention: true,
  },
  checking: { ...STATUS_META.running, label: "Starting...", attention: true, detail: "checking its health" },
  "not-running": {
    label: "Not running",
    color: "var(--color-danger)",
    soft: "var(--color-danger-soft)",
    attention: true,
  },
};

/** Deploy-verdict wording for the drawer's "Last deploy" line. */
export const LAST_DEPLOY_LABEL: Record<string, string> = {
  done: "Succeeded",
  running: "In progress",
  error: "Failed",
  idle: "Never deployed",
  queued: "Queued",
  cancelled: "Canceled",
};

export interface ServiceStatusContext {
  deployments?: readonly AppDeployment[];
  pendingAction?: ServiceLifecycleAction;
}

const ACTION_STATE = {
  deploy: "deploying",
  redeploy: "deploying",
  stop: "stopping",
  start: "starting",
  restart: "restarting",
  rollback: "rolling-back",
  delete: "deleting",
} as const;

const TRANSITION_LABELS = {
  deploying: "Deploying...",
  queued: "Queued",
  stopping: "Stopping...",
  starting: "Starting...",
  restarting: "Restarting...",
  "rolling-back": "Rolling back...",
  deleting: "Deleting...",
} as const;

/** Deployment history is more specific than Dokploy's coarse applicationStatus. */
export function latestDeploymentStatus(status: string, context?: ServiceStatusContext): string {
  return newestDeployment(context?.deployments ?? [])?.status ?? status;
}

export function resolveLastDeployLabel(status: string, context?: ServiceStatusContext & { runtime?: ServiceRuntime }): string | null {
  // Dokploy keeps no deployments of databases, and Stop sets their status to idle.
  if (status === "idle" && !context?.deployments && context?.runtime?.desired !== undefined) return null;
  const latest = latestDeploymentStatus(status, context);
  return LAST_DEPLOY_LABEL[latest] ?? latest;
}

/** Runtime truth shared by badges and lifecycle controls. */
export function resolveServiceState(status: string, runtime?: ServiceRuntime, context?: ServiceStatusContext) {
  if (context?.pendingAction) return ACTION_STATE[context.pendingAction];
  const deployment = latestDeploymentStatus(status, context);
  if (deployment === "running") return "deploying";
  if (deployment === "queued") return "queued";
  if (!runtime) {
    // Stop changes the current lifecycle status without replacing the last
    // successful deployment. Remote services have no local runtime evidence.
    if (status === "idle" && context?.deployments?.length) return "stopped";
    return deployment === "done" ? "running" : deployment === "error" ? "error" : "idle";
  }
  // A completed/failed deployment says nothing about whether an existing
  // container is still serving traffic. Runtime wins once deployment settles.
  if (runtime.health === "running" || runtime.health === "degraded") return runtime.health;
  if (runtime.desired === 0) return "stopped";
  if (runtime.health === "checking") return "checking";
  if (runtime.desired !== undefined && runtime.desired > 0) return "not-running";
  // An empty runtime on a never-deployed service remains idle. Dokploy's Stop sets
  // the status to idle; without that, missing containers are a failure.
  if (runtime.total === 0 && deployment === "idle") return "idle";
  if (status === "idle") return "stopped";
  return "not-running";
}

export function isServiceTransitioning(status: string, runtime?: ServiceRuntime, context?: ServiceStatusContext): boolean {
  return resolveServiceState(status, runtime, context) in TRANSITION_LABELS;
}

/** No lifecycle action while a deployment is already in progress. */
export function resolveServiceAction(status: ServiceStatus, runtime?: ServiceRuntime, context?: ServiceStatusContext) {
  const state = resolveServiceState(status, runtime, context);
  if (state in TRANSITION_LABELS) return null;
  // No containers at all (never deployed, or removed): Start has nothing to
  // start, so offer a fresh deploy instead.
  if (state === "idle" || (runtime?.total === 0 && runtime.desired === undefined)) return "deploy";
  if (state === "running" || state === "degraded" || state === "checking") return "stop";
  // Docker starts it again and again by itself. One more start changes nothing, but somebody may want it to end.
  if (state === "not-running" && (runtime?.desired || runtime?.restarting)) return "stop";
  return "start";
}

/** Display the same runtime state on the grid, canvas and drawer. */
export function resolveServiceDisplay(status: string, runtime?: ServiceRuntime, context?: ServiceStatusContext): StatusDisplay {
  const state = resolveServiceState(status, runtime, context);
  if (state in TRANSITION_LABELS) return {
    ...STATUS_META.running,
    label: TRANSITION_LABELS[state as keyof typeof TRANSITION_LABELS],
    attention: true,
  };
  if (state === "idle" || state === "error") return STATUS_META[state];
  if (state === "stopped") return { ...STATUS_META.idle, label: "Stopped" };
  // On another server, or without an answer from Docker, only the last deployment is known.
  if (!runtime) return { ...STATUS_META.idle, label: "Deployed", detail: "live status unknown", attention: true };
  const meta = RUNTIME_META[state as ServiceRuntime["health"]];
  if (state === "running" || state === "checking") return meta;
  if (runtime.total > 0) return { ...meta, detail: `${runtime.running}/${runtime.total} containers running` };
  // Without a successful deployment there may never have been containers.
  return { ...meta, detail: latestDeploymentStatus(status, context) === "error" ? "deployment failed" : "containers are gone" };
}
