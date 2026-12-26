import "server-only";
import { createHash } from "node:crypto";
import {
  checkServiceDetail, hasSystemCredentials, request, withSystemSession, type verifySessionForRequest,
} from "./dokploy";
import { readState, updateState } from "./platform/state";
import { emitProjectWebhook, listDeployWebhookProjects, type WebhookScope } from "./project-webhooks";

type Tree = Awaited<ReturnType<typeof verifySessionForRequest>>["tree"];
type Target = WebhookScope & {
  since: number;
  environmentId: string;
  kind: "application" | "compose";
  id: string;
};
type Deployment = {
  deploymentId: string; status: string; createdAt?: string; finishedAt?: string;
  applicationId?: string | null; composeId?: string | null;
};
type Detail = {
  applicationId?: string; composeId?: string;
  environment?: { project?: { organizationId?: string } };
  deployments?: Deployment[];
};
const validId = (id: unknown): id is string => typeof id === "string" && /^[\w-]{1,128}$/.test(id);
const namespace = "deployment-webhooks";
const empty = () => ({ seen: [] as { id: string; at: number }[] });

/** Only subscribed, unambiguous services in the system account's current tree.
 * Resolve identities again each tick so a moved service stops reporting. */
function targets(tree: Tree, subscriptions: (WebhookScope & { since: number })[]) {
  const result: Target[] = [];
  const counts = new Map<string, number>();
  const projects = new Map<string, number>();
  const environments = new Map<string, number>();
  for (const project of tree) {
    projects.set(project.projectId, (projects.get(project.projectId) ?? 0) + 1);
    const scope = subscriptions.find(s => s.projectId === project.projectId && s.organizationId === project.organizationId);
    for (const env of project.environments) {
      const { environmentId } = env;
      environments.set(environmentId, (environments.get(environmentId) ?? 0) + 1);
      const add = (id: string, kind: Target["kind"]) => {
        counts.set(id, (counts.get(id) ?? 0) + 1);
        if (!scope || !validId(id) || !validId(environmentId) ||
            (env.projectId !== undefined && env.projectId !== scope.projectId)) return;
        result.push({ ...scope, environmentId, kind, id });
      };
      for (const row of env.applications ?? []) add(row.applicationId, "application");
      for (const row of env.compose ?? []) add(row.composeId, "compose");
    }
  }
  return result.filter(target => counts.get(target.id) === 1 &&
    projects.get(target.projectId) === 1 && environments.get(target.environmentId) === 1);
}

async function scanService(target: Target) {
  const { id, kind, projectId, environmentId, organizationId, since } = target;
  const key = kind === "compose" ? "composeId" : "applicationId";
  const otherKey = kind === "compose" ? "applicationId" : "composeId";
  const detail = await request<Detail>(`${kind}.one?${key}=${encodeURIComponent(id)}`);
  checkServiceDetail(kind, id, target, detail);
  const org = detail.environment?.project?.organizationId;
  if (detail[key] !== id || detail[otherKey] != null || (org !== undefined && org !== organizationId)) return;

  const now = Date.now();
  const cutoff = Math.max(since, now - 86_400_000);
  const outcomes = (detail.deployments ?? []).flatMap(row => {
    const { deploymentId, status } = row;
    const at = Date.parse(row.finishedAt || row.createdAt || "");
    if ((status !== "done" && status !== "error") || !Number.isFinite(at) || at < cutoff || at > now ||
        !validId(deploymentId) || row[otherKey] != null || (row[key] != null && row[key] !== id)) return [];
    return [{ id: deploymentId, at, status }];
  });
  if (!outcomes.length) return;
  // Reserve terminal events before any I/O with the destination. Multiple
  // dashboard replicas sharing the store can observe the same deployment.
  const scope = createHash("sha256").update(JSON.stringify([
    process.env.DOKPLOY_URL, organizationId, projectId, environmentId, kind, id,
  ])).digest("hex");
  const previous = await readState(namespace, scope, empty);
  const seen = new Set(previous.seen.map(event => event.id));
  if (outcomes.every(event => seen.has(event.id))) return;
  const fresh = await updateState(namespace, scope, empty, state => {
    state.seen = state.seen.filter(event => event.at >= cutoff);
    const reserved = new Set(state.seen.map(event => event.id));
    return outcomes.filter(event => {
      if (reserved.has(event.id)) return false;
      reserved.add(event.id);
      state.seen.push({ id: event.id, at: event.at });
      return true;
    });
  });
  for (const event of fresh) {
    await emitProjectWebhook(projectId, event.status === "done" ? "deploy.succeeded" : "deploy.failed", {
      serviceId: id, environmentId, deploymentId: event.id, occurredAt: event.at,
    }, organizationId);
  }
}

/** Scheduler only. Observe completed deployments from every source, including
 * CLI and Git pushes, without depending on an open activity panel. */
export async function scanDeploymentWebhooks() {
  if (!hasSystemCredentials()) return;
  const subscriptions = await listDeployWebhookProjects();
  if (!subscriptions.length) return;
  await withSystemSession(async () => {
    const services = targets(await request<Tree>("project.all"), subscriptions);
    for (let i = 0; i < services.length; i += 4) {
      // One inaccessible/deleted service cannot prevent other projects reporting.
      await Promise.allSettled(services.slice(i, i + 4).map(scanService));
    }
  });
}
