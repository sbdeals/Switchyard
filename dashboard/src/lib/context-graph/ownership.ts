/** Compose and Swarm labels can coexist. A matching label cannot override
 * another service's ownership. Stack services use <namespace>_<service>. */
export function ownsContextContainer(labels: Record<string, string> | undefined, appName: string): boolean {
  if (!labels || !appName) return false;
  const swarm = labels["com.docker.swarm.service.name"];
  const stack = labels["com.docker.stack.namespace"];
  const compose = labels["com.docker.compose.project"];
  if (stack !== undefined && stack !== appName || compose !== undefined && compose !== appName) return false;
  if (swarm === undefined) return stack === appName || compose === appName;
  return swarm === appName || (stack === appName && swarm.startsWith(appName + "_"));
}
