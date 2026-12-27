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

/** A Docker selector must identify at most one local service. Missing
 * placement cannot rule out a conflicting service on the local engine. */
export function ambiguousRuntimeNames(services: readonly { appName: string; serverId?: string | null }[]) {
  const names = new Set<string>();
  const conflicts = new Set<string>();
  for (const { appName, serverId } of services) {
    if (serverId || !appName) continue;
    if (names.has(appName)) conflicts.add(appName);
    names.add(appName);
  }
  return conflicts;
}
