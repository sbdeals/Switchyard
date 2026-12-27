import type { ServiceRuntime } from "./dokploy";
import { resolveRuntimeHealth, RUNTIME_META, STATUS_META } from "./service-meta";
export { deploymentStatusLabel } from "./service-meta";

export function deploymentStatusColor(status: string): string {
  switch (status) {
    case "done": return "var(--color-fg-muted)";
    case "failed":
    case "error": return STATUS_META.error.color;
    case "running": return STATUS_META.running.color;
    default: return STATUS_META.idle.color;
  }
}

export function currentRuntimeLabel(runtime?: ServiceRuntime): string {
  const health = resolveRuntimeHealth(runtime);
  if (!runtime || !health || !RUNTIME_META[health]?.label) return "Unavailable";
  return `${RUNTIME_META[health].label} (${runtime.running}/${runtime.total})`;
}
