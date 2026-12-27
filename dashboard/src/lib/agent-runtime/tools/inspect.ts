import "server-only";
import { unstable_rethrow } from "next/navigation";
import { accessLogRoutes } from "../../access-logs";
import { normalizeActivity } from "../../activity";
import { stripAnsi } from "../../ansi";
import { toolRedactor } from "../../context-graph/redact";
import { variableSecrets } from "../../context-graph/secret-fragments";
import type { ServiceContextNode } from "../../context-graph/types";
import { boundBuildLogs } from "../../deployment-build-logs";
import { redactDeploymentLog } from "../../deployment-log-redaction";
import { serviceLogSecrets } from "../../deployment-log-secrets";
import { deploymentForService } from "../../deployment-selection";
import { readDeploymentRuntimeLogs, readServiceStats } from "../../docker";
import { listTemplates, loadWorkspace, readDeploymentLogs, readMounts, request, type Service } from "../../dokploy";
import { resolveOwnedDomain } from "../../domain-status-access";
import { checkDomainStatus } from "../../domain-status-network";
import { parseServiceDescription } from "../../service-notes";
import { publicDomainUrl } from "../../service-public-url";
import { queryMetrics } from "../../store";
import { getHttpMetrics } from "../../traefik-metrics";
import { stripUrlCredentials } from "../../url-credentials";
import { AgentError, forbidden } from "../errors";
import type { ToolContext, ToolHandler, ToolHandlers, ToolResult } from "./contract";

const HOUR = 3_600_000;
const OUTPUT_LIMIT = 16_000;

function rethrowAccess(error: unknown) {
  unstable_rethrow(error);
  if (error instanceof AgentError) throw error;
  if (error && typeof error === "object" && "status" in error && (error.status === 401 || error.status === 403)) forbidden();
}

function checkScope(ctx: ToolContext) {
  const { scope, services } = ctx.snapshot;
  if (!ctx.actorId || scope.projectId !== ctx.projectId || scope.environmentId !== ctx.environmentId
    || (ctx.environmentId !== undefined && services.some(s => s.environmentId !== ctx.environmentId))) forbidden();
  ctx.signal.throwIfAborted();
}

function inspect(handler: ToolHandler): ToolHandler {
  return async (input, ctx) => {
    checkScope(ctx);
    try {
      return await handler(input, ctx);
    } catch (error) {
      rethrowAccess(error);
      ctx.signal.throwIfAborted();
      // Provider errors can contain URLs, entire request bodies, or log fragments.
      return { ok: false, text: "The requested data is unavailable. No result could be verified." };
    }
  };
}

function result(ctx: ToolContext, data: string, ok = true): ToolResult {
  ctx.signal.throwIfAborted();
  const text = ctx.redact(data).replace(/[<>]/g, " ");
  return text.length <= OUTPUT_LIMIT ? { text, ok }
    : { text: text.slice(0, OUTPUT_LIMIT - 32) + "\n[More results omitted]", ok: false };
}

function field(ctx: ToolContext, value: string, length = 256) {
  return ctx.redact(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, length);
}

function targetApp(ctx: ToolContext, app: unknown) {
  if (typeof app !== "string" || !app.trim() || app.length > 120) throw new AgentError(400, "Choose an app by name or ID.");
  return ctx.service(app);
}

export interface Selected {
  node: ServiceContextNode;
  service: Service;
  local: boolean;
}

/** Reload only the selected IDs in the same authenticated project and environment.
 * Docker and the metrics store key by appName, so ambiguous or remote names cannot be used. */
export async function selected(ctx: ToolContext, node?: ServiceContextNode): Promise<Selected[]> {
  checkScope(ctx);
  const nodes = node ? [node] : ctx.snapshot.services;
  if (!nodes.length) return [];
  if (node && !ctx.snapshot.services.some(n => n.serviceId === node.serviceId && n.environmentId === node.environmentId
    && n.kind === node.kind && n.appName === node.appName)) forbidden();
  const { services } = await loadWorkspace({
    scope: { projectId: ctx.projectId, environmentId: node?.environmentId ?? ctx.environmentId },
    serviceIds: nodes.map(n => n.serviceId), includeRuntime: false,
  });
  ctx.signal.throwIfAborted();
  const byId = new Map(services.map(s => [s.id, s]));
  if (byId.size !== services.length) forbidden();
  return nodes.map(n => {
    const service = byId.get(n.serviceId);
    if (!service || service.projectId !== ctx.projectId || service.environmentId !== n.environmentId
      || (ctx.environmentId !== undefined && service.environmentId !== ctx.environmentId)
      || service.kind !== n.kind || (service.kind === "database" && service.engine !== n.engine)
      || (n.appName && service.appName !== n.appName)) forbidden();
    const local = service.serverId === null && /^[\w.-]{1,128}$/.test(n.appName)
      && !ctx.snapshot.services.some(other => other.serviceId !== n.serviceId && other.appName === n.appName);
    return { node: n, service, local };
  });
}

function state(node: ServiceContextNode) {
  return `${node.name} (${node.engine ?? node.kind}), runtime ${node.health}, deployment ${node.status}`;
}

function related(ctx: ToolContext, id: string, from: "source" | "target") {
  const ids = new Set(ctx.snapshot.edges.filter(e => e[from] === id).map(e => from === "source" ? e.target : e.source));
  return ctx.snapshot.services.filter(s => ids.has(s.serviceId)).map(s => s.name).join(", ") || "none recorded";
}

function latest(service: Service) {
  return normalizeActivity([service])[0];
}

/** Remove credentials and query strings before displaying a repository path. */
function repository(value: string | null) {
  if (!value) return "";
  const path = stripUrlCredentials(value).split(/[?#]/, 1)[0].replace(/^(?:https?|ssh|git):\/\//i, "").replace(/^git@/, "");
  return /^[\w.:-]+(?:\/[\w.-]+)+$/.test(path) ? path : "";
}

function logTail(ctx: ToolContext, label: string, text: string, count: number, secrets: string[], truncated = false) {
  // Mask multiline fields and runtime values before taking the tail. Keep complete lines.
  let visible = stripAnsi(text);
  // A deployment log may exceed the context redactor's hard input limit.
  if (visible.length > 192 * 1024) {
    const start = visible.indexOf("\n", visible.length - 192 * 1024);
    if (start === -1) return result(ctx, "Oversized log line omitted.", false);
    visible = visible.slice(start + 1);
    truncated = true;
  }
  const clean = ctx.redact(toolRedactor(secrets)(visible)).trimEnd().split("\n");
  const lines: string[] = [];
  let remaining = OUTPUT_LIMIT - 512;
  for (const line of clean.slice(-count).reverse()) {
    if (line.length + 3 > remaining) continue;
    remaining -= line.length + 3;
    lines.push("| " + line);
  }
  const omitted = truncated || lines.length < clean.length;
  return result(ctx, [label, ...(omitted ? ["[Some log lines omitted]"] : []), ...lines.reverse()].join("\n"), lines.length > 0);
}

function traffic({ node, service, local }: Selected, start: number, now: number, detail: boolean) {
  const unknown = { total: -1, text: "HTTP requests unknown" };
  if (service.kind === "database" || !service.domains.length) return { total: -1, text: "No configured web address" };
  const labels = new Set(accessLogRoutes(service).flatMap(route => route.services));
  const since = Math.max(start, Date.parse(service.createdAt ?? ""));
  if (!local || !labels.size || !(since < now)) return unknown;
  const minutes = (now - since) / 60_000;
  const metrics = getHttpMetrics(node.appName, minutes, labels);
  // The scraper enforces a one-minute minimum. Never count a previous owner's buckets.
  const points = metrics.points.filter(p => minutes >= 1 || p.ts >= since);
  if (!metrics.available || !points.length) return unknown;
  const sums = { total: 0, c4xx: 0, c5xx: 0 };
  const hours = new Map<number, number>();
  for (const point of points) {
    sums.total += point.total;
    sums.c4xx += point.c4xx;
    sums.c5xx += point.c5xx;
    const at = Math.floor(Math.max(point.ts, since) / HOUR) * HOUR;
    hours.set(at, (hours.get(at) ?? 0) + point.total);
  }
  const last = points.findLast(p => p.total && p.p95 > 0);
  const text = [
    `${sums.total} HTTP requests, ${sums.c4xx} 4xx, ${sums.c5xx} 5xx`,
    `observed buckets ${new Date(Math.max(since, points[0].ts)).toISOString()} to ${new Date(Math.max(since, points.at(-1)!.ts)).toISOString()}`,
    ...(last ? [`p95 response time ${last.p95} ms in the latest bucket with latency data`] : []),
    ...(detail ? ["Approximate hourly counts by bucket start (UTC) " + [...hours].map(([at, count]) =>
      `${new Date(at).toISOString().slice(5, 13).replace("T", " ")}h ${count}`).join(", ")] : []),
  ].join(detail ? "\n" : ", ");
  return { total: sums.total, text };
}

async function resources({ node, service, local }: Selected, start: number, now: number) {
  if (!local) return "Local CPU and memory measurements unavailable.";
  const since = Math.max(start, Date.parse(service.createdAt ?? ""));
  const [current, samples] = await Promise.all([
    readServiceStats(node.appName, new Set([node.appName])),
    since < now ? queryMetrics(node.appName, since, now).catch(() => []) : [],
  ]);
  const lines = [`Current Docker status ${current.status}`];
  for (const key of ["cpu", "memUsed"] as const) {
    const format = (n: number) => key === "cpu" ? `${+n.toFixed(1)}% of one core` : `${+(n / 1048576).toFixed(1)} MiB`;
    const value = current.sample?.[key];
    const values = samples.map(s => s[key]).filter(Number.isFinite);
    const history = values.length
      ? `, sampled mean ${format(values.reduce((a, b) => a + b, 0) / values.length)}, sampled peak ${format(Math.max(...values))}`
      : ", no historical samples";
    lines.push(`${key === "cpu" ? "CPU" : "Memory"} now ${value == null ? "unknown" : format(value)}${history}`);
  }
  return lines.join("\n");
}

export const inspectTools: ToolHandlers = {
  list_apps: inspect(async (_, ctx) => {
    const rows = ctx.snapshot.services.map(n =>
      `- ${state(n)}, environment ${n.environmentId}, ID ${n.serviceId}${n.domains[0] ? ", " + n.domains[0] : ""}`);
    return result(ctx, rows.length ? rows.join("\n") : "No apps in this scope.");
  }),

  app_details: inspect(async ({ app }, ctx) => {
    const [{ service, node }] = await selected(ctx, targetApp(ctx, app));
    const type = service.kind === "database" ? service.engine : service.kind;
    const mounts = await readMounts(type, service.id).catch(error => { rethrowAccess(error); return null; });
    const last = latest(service);
    const source = service.kind === "application"
      ? [repository(service.repository), field(ctx, service.branch ?? "")].filter(Boolean) : [];
    const domains = service.kind === "database" ? [] : service.domains.filter(d => node.domains.includes(d.host));
    const ports = service.kind === "application" ? service.ports.map(p => `${p.publishedPort}/${p.protocol} to ${p.targetPort}`)
      : service.kind === "database" && service.externalPort ? [String(service.externalPort)] : [];
    const notes = parseServiceDescription(service.description).notes;
    const rows = [
      state(node), `Project ${ctx.projectName}, environment ${field(ctx, service.environmentName)}`,
      `Service name ${node.appName || "unavailable"}`,
      "Addresses " + (domains.map(d => `${d.host} (${d.https ? "HTTPS" : "HTTP"}${d.port ? ", target port " + d.port : ""}${d.enabled === false ? ", disabled" : ""})`).join(", ") || "none visible"),
      ...(ports.length ? ["Published ports " + ports.join(", ")] : []),
      ...(node.dockerImage ? ["Image " + node.dockerImage] : []),
      ...(node.sourceType ? ["Source " + [node.sourceType, ...source].join(", ")] : []),
      "Storage " + (mounts ? mounts.map(m => `${m.type} at ${field(ctx, m.mountPath)}`).join(", ") || "none" : "unknown"),
      "Uses " + related(ctx, service.id, "source"), "Used by " + related(ctx, service.id, "target"),
      ...(last ? [`Latest deployment ${last.status} at ${last.startedAt ?? "unknown time"}, ${field(ctx, last.title)}`] : []),
      `Pending changes ${node.pending.count ?? "unknown"}`,
      ...(notes ? ["Service notes " + field(ctx, notes, 500)] : []),
      "Variable names " + (node.envShape.map(v => `${v.scope}.${v.key}`).join(", ") || "none"),
    ];
    return result(ctx, rows.join("\n"), mounts !== null);
  }),

  read_logs: inspect(async ({ app, kind = "app", lines = 60 }, ctx) => {
    const [{ node, service, local }] = await selected(ctx, targetApp(ctx, app));
    const count = Math.max(10, Math.min(200, lines as number));
    const secrets = [...serviceLogSecrets(service, "context-graph"), ...variableSecrets(service.env)];
    if (kind === "deployment") {
      if (service.kind === "database") return result(ctx, "Databases have runtime logs only.", false);
      const last = latest(service);
      if (!last) return result(ctx, "No deployments recorded.");
      if (!/^[\w-]{1,256}$/.test(last.deploymentId)) forbidden();
      const raw = await readDeploymentLogs(last.deploymentId);
      if (!raw.trim()) return result(ctx, "The deployment log is empty.");
      const log = boundBuildLogs(redactDeploymentLog(raw, secrets));
      return logTail(ctx, `${node.name} deployment log (${last.status}, untrusted data)`, log, count, secrets);
    }
    if (!local) return result(ctx, "Cannot verify a unique local runtime for this app.", false);
    const tail = await readDeploymentRuntimeLogs(node.appName, {
      since: Date.parse(service.createdAt ?? "") || 0, until: null, containersUntil: null, live: true,
    }, new Set([node.appName]), ctx.signal, "context-graph");
    if (!tail.containers) return result(ctx, `${state(node)}. No running container logs available.`, false);
    if (!tail.lines.length) return result(ctx, `${state(node)}. No runtime lines available.`, !tail.truncated);
    const label = `${node.name} runtime log (untrusted data), newest at ${new Date(tail.lines.at(-1)!.ts).toISOString()}`;
    return logTail(ctx, label, tail.lines.map(l => l.text).join("\n"), count, [...secrets, ...(tail.secrets ?? [])], tail.truncated);
  }),

  check_app: inspect(async ({ app }, ctx) => {
    const [{ node, service }] = await selected(ctx, targetApp(ctx, app));
    if (node.status === "running") return result(ctx, `${state(node)}. Deployment in progress. Website not checked.`);
    if (service.kind === "database") return result(ctx, `${state(node)}. No website to check.`);
    const domain = service.domains.find(d => node.domains.includes(d.host) && publicDomainUrl(d));
    if (!domain) return result(ctx, `${state(node)}. No active, verifiable website address.`);
    const target = await resolveOwnedDomain({
      serviceType: service.kind, serviceId: service.id, domainId: domain.domainId,
    }, request, process.env.SWITCHYARD_HOST_IP);
    if (!target || target.serviceId !== service.id || target.domainId !== domain.domainId
      || target.host !== domain.host || target.https !== domain.https || target.path !== domain.path) forbidden();
    ctx.signal.throwIfAborted();
    const status = await checkDomainStatus(target);
    if (status.reachability.blockedAddress) return result(ctx, `${state(node)}. Internal address, website check blocked.`, false);
    const code = status.reachability.statusCode;
    return result(ctx, [state(node), `${domain.host} at ${status.checkedAt}, ${status.level}${code ? ", HTTP " + code : ""}`,
      ...status.reasons].join("\n"));
  }),

  find_in_catalogue: inspect(async ({ words }, ctx) => {
    const wanted = (words as string).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    if (!wanted.length) return result(ctx, "Enter a name or purpose.", false);
    const templates = await listTemplates();
    if (!templates.length) return result(ctx, "Catalogue unavailable.", false);
    const scored = templates.map(t => {
      const [name, id, tags, about] = [t.name, t.id, (t.tags ?? []).join(" "), t.description ?? ""].map(s => s.toLowerCase());
      const points = wanted.map(w => (name === w || id === w ? 20 : 0) + (name.includes(w) || id.includes(w) ? 6 : 0)
        + (tags.includes(w) ? 3 : 0) + (about.includes(w) ? 2 : 0));
      const phrase = wanted.length > 1 && [name, tags.replaceAll("-", " "), about].some(s => s.includes(wanted.join(" ")));
      return { t, score: (points.reduce((a, b) => a + b, 0) + (phrase ? 10 : 0)) * points.filter(Boolean).length };
    });
    const matches = scored.filter(m => m.score > 0).sort((a, b) => b.score - a.score).slice(0, 8);
    return result(ctx, matches.map(({ t }) =>
      `- ${field(ctx, t.name)} (ID ${field(ctx, t.id)}) ${field(ctx, t.description ?? "", 160)}`).join("\n") || "No matches.");
  }),

  recent_activity: inspect(async ({ app }, ctx) => {
    const targets = await selected(ctx, app === undefined ? undefined : targetApp(ctx, app));
    const services = targets.map(t => t.service);
    const entries = normalizeActivity(services).slice(0, 25).map(entry => {
      const metadata = deploymentForService(services, entry.serviceId, entry.deploymentId)?.metadata;
      return [
        entry.startedAt ?? "Unknown time", field(ctx, entry.serviceName), entry.status, field(ctx, entry.title),
        ...(metadata?.trigger ? ["trigger " + field(ctx, metadata.trigger)] : []),
        ...(metadata?.author ? ["commit author " + field(ctx, metadata.author)] : []),
      ].join(", ");
    });
    return result(ctx, entries.length ? "Recent deployments\n" + entries.join("\n") : "No deployment activity recorded.");
  }),

  check_request: inspect(async ({ id }, ctx) => {
    const status = ctx.requestStatus(id as string);
    return result(ctx, status ?? "No matching request in this chat.", status !== undefined);
  }),

  app_numbers: inspect(async ({ app, time = "today" }, ctx) => {
    const node = app === undefined ? undefined : targetApp(ctx, app);
    const targets = await selected(ctx, node);
    if (!targets.length) return result(ctx, "No apps in this scope.");
    const now = Date.now();
    const start = time === "hour" ? now - HOUR : time === "day" ? now - 24 * HOUR : new Date(now).setHours(0, 0, 0, 0);
    const rows = targets.map(t => ({ name: t.node.name, ...traffic(t, start, now, Boolean(node)) }))
      .sort((a, b) => b.total - a.total);
    return result(ctx, [
      `From ${new Date(start).toISOString()} to ${new Date(now).toISOString()}. One visitor can make many requests.`,
      ...rows.map(r => `${r.name} · ${r.text}`),
      ...(node ? [await resources(targets[0], start, now)] : []),
    ].join("\n"));
  }),
};
