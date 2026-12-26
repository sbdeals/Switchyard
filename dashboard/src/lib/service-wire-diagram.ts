import { aiProviderLabels, type AiNode } from "./ai-node";
import { planBadge } from "./ai-nodes/connection";
import { aiCanvasId, classifyConnection } from "./canvas-flow";
import { resolveNodeRole, type CanvasNodeRole } from "./canvas-node-roles";
import type { Service } from "./dokploy";
import { dockerImageBasename } from "./service-icon";
import { detectServiceIntegrations, type ServiceIntegrationHint } from "./service-integration-hints";
import { getServicePublicUrls } from "./service-public-url";
import { buildServiceReferenceGraph, type ServiceEdge, type ServiceReferenceGraph } from "./service-references";
import { parseServiceDescription } from "./service-notes";
import type { ServiceWire } from "./wire-bus/types";
import { isWireId } from "./wire-bus/validation";

export interface ServiceWireInputs {
  service: Service;
  services: readonly Service[];
  graph?: {
    edges: readonly (ServiceEdge & { kind?: "reference" | "inferred"; variables?: readonly string[] })[];
    warnings?: ServiceReferenceGraph["warnings"];
  };
  aiNodes?: readonly AiNode[];
  wires?: readonly ServiceWire[];
}

type Side = "upstream" | "downstream";
type Protocol = ServiceIntegrationHint["protocol"] | "HTTPS" | "SQL" | "MongoDB" | "Events" | "AI";

export interface WireNode {
  id: string;
  label: string;
  protocol: Protocol;
  detail: string;
  serviceId?: string;
  role?: CanvasNodeRole;
  badge?: string;
  topics?: string[];
}

function serviceWords(service: Service) {
  const image = service.kind === "application" && service.sourceType !== "docker" ? "" : dockerImageBasename(service.dockerImage);
  return [service.name, service.appName, image].join(" ").replace(/_/g, " ");
}

function storeProtocol(service: Service): Protocol {
  if (service.kind === "database") {
    if (service.engine === "redis") return "Redis";
    if (service.engine === "mongo") return "MongoDB";
    return "SQL";
  }
  const words = serviceWords(service);
  if (/\b(redis|valkey)\b/i.test(words)) return "Redis";
  if (/\bmongo(db)?\b/i.test(words)) return "MongoDB";
  if (/\b(postgres(ql)?|mysql|mariadb|pgvector)\b/i.test(words)) return "SQL";
  return "Storage";
}

// The reference graph points from the consumer to the referenced service.
// Providers supply their consumers, whereas a store normally receives writes.
// Reporting and replication jobs consume a store's output.
function referenceFlow(source: Service, target: Service, variables: readonly string[], selected: Service) {
  const from = resolveNodeRole(source);
  const to = resolveNodeRole(target);
  const type = classifyConnection(variables, from, to);
  if (to === "ai") return { producer: target, protocol: "Local AI" as const };
  const store = target.kind === "database" || to === "database" || type === "database" ||
    variables.some(key => /^(?:S3|R2|MINIO|STORAGE|BUCKET)_/.test(key));
  if (store) {
    // In a store's own overview, distinguish dashboards consuming its data
    // from ordinary client apps (including APIs inferred as dashboards).
    const words = serviceWords(source);
    const dashboard = parseServiceDescription(source.description).role === "dashboard" || /\bdashboard\b/i.test(words);
    const reads = /\b(backups?|replicas?|reports?|reporting|analytics|grafana|metabase)\b/i.test(words) ||
      (target === selected && dashboard);
    return { producer: reads ? target : source, protocol: storeProtocol(target) };
  }
  const protocol: Protocol = variables.some(key => /(^|_)WEBHOOK(_|$)/i.test(key)) ? "Webhook"
    : type === "ai" ? "Local AI" : type === "event" ? "Events" : type === "http" ? "HTTP" : "Data";
  return { producer: from === "input" || from === "trigger" || from === "database" ? source : target, protocol };
}

function modelNode(model: AiNode, evidence: string): WireNode {
  const badge = planBadge(model.plan) ?? aiProviderLabels[model.providerType];
  return {
    id: aiCanvasId(model), label: model.name, badge,
    protocol: (model.plan ? model.plan.tier === "local" : model.providerType === "ollama" || model.providerType === "vllm")
      ? "Local AI" : "AI",
    detail: [evidence, badge, model.plan?.tier === "local" ? "Local goal" : "Location unverified"].join(" · "),
  };
}

/** Project only display metadata. No service objects, endpoints, paths, env values or wire payloads. */
export function buildServiceWireDiagram({ service, services, graph, aiNodes = [], wires = [] }: ServiceWireInputs) {
  const sameScope = (item: Pick<Service, "projectId" | "environmentId">) =>
    item.projectId === service.projectId && item.environmentId === service.environmentId;
  const peers = new Map(services.filter(sameScope).map(s => [s.id, s]));
  peers.set(service.id, service);
  const models = service.kind === "database" ? [] : aiNodes.filter(sameScope);
  const references: NonNullable<ServiceWireInputs["graph"]> = graph ?? buildServiceReferenceGraph([...peers.values()]);
  const sides = { upstream: new Map<string, WireNode>(), downstream: new Map<string, WireNode>() };
  const add = (side: Side, node: WireNode) => sides[side].set(node.id, node);

  const [url] = getServicePublicUrls(service);
  if (url) {
    const protocol = url.startsWith("https:") ? "HTTPS" : "HTTP";
    add("upstream", {
      id: "traffic", label: "Public traffic", protocol,
      detail: `Public ${protocol} domain ${new URL(url).hostname}`,
    });
  }

  // A bus route is directional evidence. Group retries and topics by peer
  // without losing genuinely bidirectional routes.
  const routes = { upstream: new Map<string, Set<string>>(), downstream: new Map<string, Set<string>>() };
  for (const wire of wires) {
    if (!sameScope(wire) || !isWireId(wire.topic) || wire.source === wire.target) continue;
    if (wire.source !== service.id && wire.target !== service.id) continue;
    const incoming = wire.target === service.id;
    const peerId = incoming ? wire.source : wire.target;
    if (!isWireId(peerId)) continue;
    const routesForSide = incoming ? routes.upstream : routes.downstream;
    const topics = routesForSide.get(peerId) ?? new Set<string>();
    routesForSide.set(peerId, topics.add(wire.topic));
  }
  const typed = new Set<string>();
  for (const side of ["upstream", "downstream"] as const) {
    for (const [peerId, events] of routes[side]) {
      const peer = peers.get(peerId);
      const model = models.find(m => aiCanvasId(m) === peerId || m.id === peerId);
      const topics = [...events];
      const detail = `Typed wire ${topics.join(", ")} · Events`;
      let node: WireNode;
      if (peer) {
        node = { id: "service:" + peer.id, label: peer.name, role: resolveNodeRole(peer), serviceId: peer.id, protocol: "Events", detail };
      } else if (model) {
        node = modelNode(model, detail);
      } else {
        // Bus workers need not be deployed services. Never expose an unknown
        // endpoint ID as a name or turn it into a service navigation target.
        if (peerId.startsWith("ai:") || services.some(s => s.id === peerId) || aiNodes.some(m => m.id === peerId)) continue;
        node = { id: "event:" + peerId, label: side === "upstream" ? "Event source" : "Event destination", protocol: "Events", detail };
      }
      add(side, { ...node, topics, protocol: "Events" });
      typed.add(node.id);
    }
  }

  for (const edge of references.edges) {
    if (edge.source === edge.target || (edge.source !== service.id && edge.target !== service.id)) continue;
    const source = peers.get(edge.source);
    const target = peers.get(edge.target);
    if (!source || !target) continue;
    const peer = source === service ? target : source;
    const id = "service:" + peer.id;
    if (typed.has(id)) continue;
    const variables = edge.variables;
    const { producer, protocol } = referenceFlow(source, target, variables ?? [], service);
    add(producer === service ? "downstream" : "upstream", {
      id, serviceId: peer.id, label: peer.name, role: resolveNodeRole(peer), protocol,
      detail: `${variables ? "Service reference" : "Inferred private connection"} · ${protocol}`,
    });
  }

  // The service graph resolves only deployed services. A named AI reference
  // can remain unresolved there. Match only a unique, visible model in scope.
  const named = new Set<AiNode>();
  const warnings = references.warnings;
  for (const ref of warnings && Object.hasOwn(warnings, service.id) ? warnings[service.id] : []) {
    if (ref.reason !== "missing") continue;
    const matches = models.filter(m => m.name.toLowerCase() === ref.serviceName.toLowerCase() || m.id === ref.serviceName);
    if (matches.length === 1) named.add(matches[0]);
  }
  for (const model of models) {
    const bound = model.connectedServiceIds.includes(service.id);
    if ((!bound && !named.has(model)) || typed.has(aiCanvasId(model))) continue;
    add("upstream", modelNode(model, bound ? "Connected AI node" : "AI node reference"));
  }

  const connected = [...sides.upstream.values(), ...sides.downstream.values()];
  for (const hint of service.integrationHints ?? detectServiceIntegrations(service.env)) {
    // Prefer a real node over a second generic hint for the same resource.
    if (hint.id === "local-ai" && connected.some(node =>
      node.id.startsWith("ai:") || node.role === "ai" || node.protocol === "Local AI")) continue;
    if (hint.id === "database" && (service.kind === "database" || connected.some(node =>
      (node.role === "database" && node.protocol !== "Redis") || node.protocol === "SQL" || node.protocol === "MongoDB"))) continue;
    if (hint.id === "redis" && (service.kind === "database" || connected.some(node => node.protocol === "Redis"))) continue;
    if (hint.id === "storage" && connected.some(node => node.protocol === "Storage")) continue;
    const privacy = hint.id === "local-ai" ? " · Location unverified" : "";
    add(hint.side, {
      id: hint.id, label: hint.label, protocol: hint.protocol,
      detail: `Detected from ${hint.key} · ${hint.protocol}${privacy}`,
    });
  }

  const mounted = service.mounts?.some(m => m.type === "volume" || m.type === "bind");
  const declared = service.kind === "compose" && service.declaredVolumes?.volumes.some(m => m.type === "volume" || m.type === "bind");
  if (mounted || declared) {
    add("downstream", { id: "volumes", label: "Volumes", protocol: "Storage",
      detail: mounted ? "Attached volume or bind mount · Storage" : "Declared Compose mount · Storage" });
  }
  return { upstream: [...sides.upstream.values()], downstream: [...sides.downstream.values()] };
}
