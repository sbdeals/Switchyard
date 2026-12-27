import "server-only";
import { getSharedVariables, loadWorkspace } from "../dokploy";
import { serviceLogSecrets, storedServiceDetail } from "../deployment-log-secrets";
import { readDeploymentRuntimeLogs } from "../docker";
import { CONTEXT_ID, projectContext } from "./project";
import type { ReceiveRedactor } from "./redact";
import type { ContextGraphOptions, UnifiedContextSnapshot } from "./types";

/** All reads run under the current user's Dokploy session. No background identity. */
export async function buildContextGraph(
  options: ContextGraphOptions,
  receiveRedactor?: ReceiveRedactor,
  secrets?: readonly string[],
): Promise<UnifiedContextSnapshot> {
  const { projectId, environmentId } = options;
  if (!CONTEXT_ID.test(projectId) || (environmentId !== undefined && !CONTEXT_ID.test(environmentId))) {
    throw new Error("Invalid context scope.");
  }
  const workspace = await loadWorkspace({ scope: { projectId, environmentId } });
  const project = workspace.projects.find((item) => item.projectId === projectId);
  const environments = project?.environments.filter((e) => environmentId === undefined || e.environmentId === environmentId);
  if (!environments || (environmentId !== undefined && !environments.length)) {
    throw Object.assign(new Error("Unknown project or environment."), { status: 403 });
  }
  const shared = new Map(await Promise.all(environments.map(async (e) =>
    [e.environmentId, await getSharedVariables(projectId, e.environmentId)] as const)));
  const services = workspace.services.filter((s) => s.projectId === projectId && shared.has(s.environmentId))
    .map((s) => ({ ...s, detail: storedServiceDetail(s), secrets: () => serviceLogSecrets(s, "context-graph") }));
  const allowed = new Set(services.map((s) => s.appName));

  return projectContext(options, {
    services, shared, receiveRedactor, secrets,
    async readLogs(appName) {
      // This reader verifies the owner, bounds Docker bytes and duration, and
      // includes literal masks from the actual task environment.
      const tail = await readDeploymentRuntimeLogs(appName, {
        since: 0, until: null, containersUntil: null, live: true,
      }, allowed, undefined, "context-graph");
      return { ...tail, lines: tail.lines.map((line) => line.text) };
    },
  });
}
