import type { AiNode, AiProbe } from "./ai-node";
import { resolveNodeRole, type CanvasNodeRole } from "./canvas-node-roles";
import type { ProjectNode, Service } from "./dokploy";
import { latestDeploymentStatus, resolveServiceDisplay, resolveServiceState } from "./service-meta";
import type { ReferenceWarning, ServiceReferenceGraph } from "./service-references";

export type ConnectionType = "data" | "ai" | "event" | "http" | "database" | "env-ref";
export type FlowHealth = "healthy" | "degraded" | "error" | "idle";
export type FlowTab = "logs" | "variables" | "settings";

export const aiCanvasId = (node: AiNode) => `ai:${node.id}`;

/** Filter by both IDs even on the all-projects canvas. Ignore orphaned links. */
export function aiCanvasGraph(nodes: readonly AiNode[], projects: readonly ProjectNode[], services: readonly Service[]) {
  const cards = nodes.flatMap((model) => {
    const project = projects.find((p) => p.projectId === model.projectId);
    const env = project?.environments.find((e) => e.environmentId === model.environmentId);
    return project && env ? [{
      id: aiCanvasId(model), name: model.name, kind: "ai" as const, model,
      projectName: project.name, environmentName: env.name,
    }] : [];
  });
  const sources = new Map(services.map((s) => [s.id, s]));
  const edges = cards.flatMap(({ id, model }) => model.connectedServiceIds.flatMap((source) => {
    const service = sources.get(source);
    return service && service.kind !== "database" && service.projectId === model.projectId &&
      service.environmentId === model.environmentId
      ? [{ source, target: id, kind: "ai" as const }]
      : [];
  }));
  return { cards, edges };
}

export type AiCanvasGraph = ReturnType<typeof aiCanvasGraph>;

const probeStates = {
  online: { label: "Online", health: "healthy" },
  degraded: { label: "Degraded", health: "degraded" },
  offline: { label: "Offline", health: "error" },
  unknown: { label: "Not checked", health: "idle" },
} as const;

export function aiProbeState(probe?: AiProbe) {
  return probeStates[probe?.status ?? "unknown"];
}

interface ServiceIssue {
  serviceId: string;
  kind: "service" | "reference" | "deployment" | "pending" | "upstream" | "downstream";
  health: "degraded" | "error";
  message: string;
  tab: FlowTab;
}

export type FlowIssue = ServiceIssue | {
  kind: "probe";
  nodeId: string;
  health: "degraded" | "error";
  message: string;
};

export interface ServiceFlowNode {
  service: Service;
  role: CanvasNodeRole;
  health: FlowHealth;
  reason: string;
  issues: ServiceIssue[];
  tab: FlowTab;
}

export type FlowNode = ServiceFlowNode | {
  card: AiCanvasGraph["cards"][number];
  role: "ai";
  health: FlowHealth;
  reason: string;
};

export function canvasItem(node: FlowNode) {
  return "card" in node ? node.card : node.service;
}

export interface FlowWire {
  source: string;
  target: string;
  kind: "reference" | "inferred" | "ai";
  variables: string[];
  type: ConnectionType;
  health: FlowHealth;
  reason: string;
}

export interface CanvasFlow {
  nodes: Map<string, FlowNode>;
  wires: FlowWire[];
  paths: string[][];
  truncated: boolean;
  issues: FlowIssue[];
  counts: Record<FlowHealth, number>;
}

// Match tokens, e.g. AI in AI_MODEL but not in MAIL. Pick the most specific
// signal across all referenced keys, independent of assignment order.
const variableTypes: [ConnectionType, RegExp][] = [
  ["database", /(^|_)(DATABASE|DB|POSTGRES(QL)?|PG|REDIS|MYSQL|MARIADB|MONGO(DB)?|SQLITE)(_|$)/i],
  ["database", /^(PG|REDIS|MYSQL|MONGO)(HOST|PORT|DATABASE|USER|PASSWORD)$/i],
  ["ai", /(^|_)(AI|OLLAMA|VLLM|OPENAI|ANTHROPIC|LLM|MODEL|EMBEDDINGS?|INFERENCE)(_|$)/i],
  ["event", /(^|_)(WEBHOOK|EVENTS?|QUEUE|BROKER|AMQP|RABBITMQ|KAFKA|NATS|CRON|TRIGGER|SCHEDULE)(_|$)/i],
  ["data", /(^|_)(DATA|S3|MINIO|STORAGE|BUCKET|BLOB|FILES?|UPLOADS?)(_|$)/i],
  ["http", /(^|_)(HTTPS?|NEXT_PUBLIC|API_(BASE_)?URL|BASE_URL|PUBLIC_URL|ENDPOINT|GRAPHQL)(_|$)/i],
];

export function classifyConnection(
  variables: readonly string[], source: CanvasNodeRole, target: CanvasNodeRole,
): ConnectionType {
  for (const [type, pattern] of variableTypes) {
    if (variables.some((key) => pattern.test(key))) return type;
  }
  if (target === "database") return "database";
  if (target === "ai") return "ai";
  if (source === "trigger" || target === "trigger" || target === "input") return "event";
  if (target === "dashboard") return "http";
  if (source === "input" || source === "database") return "data";
  return "env-ref";
}

function serviceNode(service: Service, warnings: readonly ReferenceWarning[]): ServiceFlowNode {
  const { status, runtime, id: serviceId } = service;
  const state = resolveServiceState(status, runtime, service);
  const display = resolveServiceDisplay(status, runtime, service);
  const label = display.detail ? `${display.label} (${display.detail})` : display.label;
  const latest = latestDeploymentStatus(status, service);
  const failed = latest === "error" || latest === "failed";
  const issues: ServiceIssue[] = [];

  if (state === "not-running") {
    issues.push({ serviceId, kind: "service", health: "error", message: label, tab: "logs" });
  } else if (state !== "running" && state !== "idle" && state !== "stopped" && state !== "error") {
    issues.push({ serviceId, kind: "service", health: "degraded", message: label, tab: "logs" });
  } else if (latest === "restarting") {
    issues.push({ serviceId, kind: "deployment", health: "degraded", message: "Restarting", tab: "logs" });
  }
  // Older replicas may still be serving after a failed rollout. A deployment
  // failure by itself does not establish a runtime outage in that case.
  if (failed && state !== "not-running" && state !== "stopped" && !service.pendingAction) {
    issues.push({
      serviceId, kind: "deployment", health: runtime ? "degraded" : "error",
      message: "Last deployment failed", tab: "logs",
    });
  }
  for (const warning of warnings) {
    const cause = warning.reason === "missing" ? "Service not found" : "Ambiguous service";
    issues.push({
      serviceId, kind: "reference", health: "degraded", tab: "variables",
      message: `${cause} · ${warning.serviceName}.${warning.variable}`,
    });
  }
  const count = service.pendingChanges?.count;
  if (count) {
    issues.push({
      serviceId, kind: "pending", health: "degraded", tab: "settings",
      message: `${count} ${count === 1 ? "change" : "changes"} not deployed`,
    });
  }
  // A successful deploy on a remote host has no live runtime observation.
  const running = state === "running" && runtime?.health === "running";
  return {
    service, role: resolveNodeRole(service), issues,
    health: issues[0]?.health ?? (running ? "healthy" : "idle"),
    reason: issues[0]?.message ?? label,
    tab: issues[0]?.tab ?? "logs",
  };
}

function wireHealth(a: FlowHealth, b: FlowHealth): FlowHealth {
  if (a === "error" || b === "error") return "error";
  if (a === "degraded" || b === "degraded") return "degraded";
  return a === "healthy" && b === "healthy" ? "healthy" : "idle";
}

function flagNeighbor(node: ServiceFlowNode, neighbor: FlowNode, kind: "upstream" | "downstream", inferred: boolean) {
  if (node === neighbor || (neighbor.health !== "degraded" && neighbor.health !== "error")) return;
  const direction = kind === "upstream" ? "Upstream consumer" : "Downstream dependency";
  node.issues.push({
    serviceId: node.service.id, kind, health: "degraded", tab: "card" in neighbor ? "variables" : "logs",
    message: `${direction} ${canvasItem(neighbor).name}${inferred ? " (inferred)" : ""} · ${neighbor.reason}`,
  });
}

// A branching DAG can have exponentially many paths. Bound the panel work
// while keeping all nodes, counts and issues available for triage.
const MAX_PATHS = 128;

function flowPaths(nodes: Map<string, FlowNode>, wires: FlowWire[]) {
  const outgoing = new Map(Array.from(nodes.keys(), (id) => [id, [] as string[]]));
  const predecessor = new Map<string, string>();
  for (const { source, target } of wires) {
    outgoing.get(source)!.push(target);
    predecessor.set(target, source);
  }
  const paths: string[][] = [];
  const visited = new Set<string>();
  const connected = [...nodes.keys()].filter((id) => outgoing.get(id)!.length);
  const roots = connected.filter((id) => !predecessor.has(id));
  // Start at graph roots, then visit components with no root (cycles).
  // Only a repeat on the current path closes a cycle. A shared suffix in
  // a diamond belongs in both paths, even if already visited.
  for (let start of [...roots, ...connected, ...nodes.keys()]) {
    if (visited.has(start)) continue;
    // A rootless component might list a leaf first. Walk back to its cycle
    // to avoid showing a connected leaf as a standalone service.
    const parents = new Set<string>();
    while (predecessor.has(start) && !parents.has(start)) {
      parents.add(start);
      start = predecessor.get(start)!;
    }
    const active = new Set<string>();
    const stack = [{ id: start, next: 0 }];
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const targets = outgoing.get(frame.id)!;
      if (frame.next === 0) {
        if (paths.length >= MAX_PATHS) return { paths, truncated: true };
        visited.add(frame.id);
        if (!targets.length || active.has(frame.id)) {
          paths.push(stack.map(({ id }) => id));
          stack.pop();
          continue;
        }
        active.add(frame.id);
      }
      if (frame.next < targets.length) {
        stack.push({ id: targets[frame.next++], next: 0 });
      } else {
        active.delete(frame.id);
        stack.pop();
      }
    }
  }
  return { paths, truncated: false };
}

function priority(issue: FlowIssue) {
  if (issue.health === "error") return 0;
  if (issue.kind === "upstream" || issue.kind === "downstream") return 3;
  return issue.kind === "pending" ? 2 : 1;
}

/** Arrows point from a consumer to its service or model dependency. */
export function buildCanvasFlow(
  services: readonly Service[], graph: ServiceReferenceGraph, aiGraph: AiCanvasGraph = { cards: [], edges: [] },
): CanvasFlow {
  const nodes = new Map<string, FlowNode>(services.map((service) => [
    service.id, serviceNode(service, Object.hasOwn(graph.warnings, service.id) ? graph.warnings[service.id] : []),
  ]));
  const wires: FlowWire[] = [];
  for (const edge of graph.edges) {
    const source = nodes.get(edge.source);
    const target = nodes.get(edge.target);
    if (!source || !target || "card" in source || "card" in target) continue;
    const variables = edge.kind === "reference" ? edge.variables : [];
    wires.push({
      ...edge, variables,
      type: classifyConnection(variables, source.role, target.role),
      health: wireHealth(source.health, target.health),
      reason: `${source.service.name} · ${source.reason} / ${target.service.name} · ${target.reason}`,
    });
    flagNeighbor(source, target, "downstream", edge.kind === "inferred");
    flagNeighbor(target, source, "upstream", edge.kind === "inferred");
  }

  // An explicit model link reports the dashboard's latest discovery probe.
  // The consumer's runtime and deployment state stay independent of that probe.
  const issues: FlowIssue[] = [];
  for (const card of aiGraph.cards) {
    const probe = card.model.lastProbe;
    const { label, health } = aiProbeState(probe);
    const reason = `AI probe · ${label}${probe ? ` (${probe.latencyMs}ms)` : ""}`;
    nodes.set(card.id, { card, role: "ai", health, reason });
    if (health === "error" || health === "degraded") {
      const hint = health === "error" ? "Check the endpoint and credentials." : "Load or select the default model.";
      issues.push({ kind: "probe", nodeId: card.id, health, message: `${reason} · ${hint}` });
    }
  }
  for (const { source, target } of aiGraph.edges) {
    const consumer = nodes.get(source);
    const model = nodes.get(target);
    if (!consumer || "card" in consumer || !model || !("card" in model)) continue;
    wires.push({ source, target, kind: "ai", type: "ai", variables: [], health: model.health, reason: model.reason });
    flagNeighbor(consumer, model, "downstream", false);
  }

  // Apply impact only after deriving all wires from direct evidence. A warning
  // on one neighbor cannot change an unrelated hop or echo around a cycle.
  const counts: CanvasFlow["counts"] = { healthy: 0, degraded: 0, error: 0, idle: 0 };
  for (const node of nodes.values()) {
    if ("service" in node && node.issues.length) {
      const first = node.issues[0];
      node.health = first.health;
      node.reason = first.message;
      node.tab = first.tab;
      issues.push(...node.issues);
    }
    counts[node.health]++;
  }
  issues.sort((a, b) => priority(a) - priority(b));
  return { nodes, wires, counts, issues, ...flowPaths(nodes, wires) };
}
