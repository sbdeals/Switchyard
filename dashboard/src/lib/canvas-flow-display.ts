import type { ConnectionType, FlowHealth, ServiceFlowNode } from "./canvas-flow";

export const CONNECTION_LABEL: Record<ConnectionType, string> = {
  data: "Data",
  ai: "AI",
  event: "Event",
  http: "HTTP",
  database: "Database",
  "env-ref": "Env ref",
};

export const HEALTH_META: Record<FlowHealth, { label: string; color: string; soft: string }> = {
  healthy: { label: "Healthy", color: "var(--color-ok)", soft: "var(--color-ok-soft)" },
  degraded: { label: "Degraded", color: "var(--color-warn)", soft: "var(--color-warn-soft)" },
  error: { label: "Error", color: "var(--color-danger)", soft: "var(--color-danger-soft)" },
  idle: { label: "Idle", color: "var(--color-idle)", soft: "var(--color-idle-soft)" },
};

export interface NodeAlert {
  label: string;
  ariaLabel: string;
  detail: string;
  health: "degraded" | "error";
}

/** The runtime badge and pending banner already cover service and pending issues. */
export function nodeAlerts(node: ServiceFlowNode): NodeAlert[] {
  const alerts: NodeAlert[] = [];
  for (const kind of ["deployment", "reference", "upstream", "downstream"] as const) {
    const issues = node.issues.filter((issue) => issue.kind === kind);
    if (!issues.length) continue;
    const labels = {
      deployment: issues[0].message,
      reference: `${issues.length} broken ref${issues.length === 1 ? "" : "s"}`,
      upstream: "Upstream",
      downstream: "Downstream",
    };
    alerts.push({
      label: labels[kind],
      ariaLabel: kind === "reference" ? `${labels[kind]} (${issues[0].message})` : issues[0].message,
      detail: issues.map((issue) => issue.message).join("\n"),
      health: issues[0].health,
    });
  }
  return alerts;
}
