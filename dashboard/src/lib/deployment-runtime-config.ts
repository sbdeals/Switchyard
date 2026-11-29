/** Current Docker Swarm settings, never a historical deployment snapshot. */
export interface CurrentSwarmConfiguration {
  replicas: number | null;
  restartPolicy: "none" | "on-failure" | "any" | null;
}

export interface DeploymentRuntimeConfigurationResult {
  configuration: CurrentSwarmConfiguration | null;
  message: string | null;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

/** Pick only safe spec fields after proving Docker resolved the exact service. */
export function normalizeCurrentSwarmConfiguration(
  inspection: unknown,
  appName: string,
): CurrentSwarmConfiguration | null {
  const spec = record(record(inspection).Spec);
  if (!appName || spec.Name !== appName) return null;
  const mode = record(spec.Mode);
  const replicas = record(mode.Replicated).Replicas;
  const policy = record(record(spec.TaskTemplate).RestartPolicy).Condition;
  return {
    replicas: !mode.Global && !mode.GlobalJob && !mode.ReplicatedJob &&
      typeof replicas === "number" && Number.isSafeInteger(replicas) && replicas >= 0 ? replicas : null,
    restartPolicy: policy === "none" || policy === "on-failure" || policy === "any" ? policy : null,
  };
}
