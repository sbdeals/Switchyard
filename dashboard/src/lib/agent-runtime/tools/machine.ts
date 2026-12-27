import "server-only";
import { readFile, readdir, statfs } from "node:fs/promises";
import { cpus, freemem, totalmem, uptime } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { unstable_rethrow } from "next/navigation";
import { readServiceStats } from "../../docker";
import { request } from "../../dokploy";
import { resolveOwnedDomain } from "../../domain-status-access";
import { checkDomainStatus } from "../../domain-status-network";
import { publicDomainUrl } from "../../service-public-url";
import { formatVolumeBytes as bytes, totalVolumeUsage } from "../../volume-usage";
import { readServiceVolumes } from "../../volume-usage.server";
import { canAdministerWorkspace } from "../../workspace-access";
import { AgentError, forbidden } from "../errors";
import type { ToolContext, ToolHandler, ToolHandlers } from "./contract";
import { selected, type Selected } from "./inspect";
import { wallProject } from "./project-wall";

export { wallFingerprint } from "./project-wall";

function rethrowAccess(error: unknown) {
  unstable_rethrow(error);
  if (error instanceof AgentError) throw error;
  if (error && typeof error === "object" && "status" in error && (error.status === 401 || error.status === 403)) forbidden();
}

function read(handler: ToolHandler): ToolHandler {
  return async (input, ctx) => {
    ctx.signal.throwIfAborted();
    if (!ctx.actorId || !canAdministerWorkspace(ctx.role) || ctx.snapshot.scope.projectId !== ctx.projectId ||
        ctx.snapshot.scope.environmentId !== ctx.environmentId ||
        ctx.snapshot.services.some(n => ctx.environmentId !== undefined && n.environmentId !== ctx.environmentId)) forbidden();
    try {
      return await handler(input, ctx);
    } catch (error) {
      ctx.signal.throwIfAborted();
      rethrowAccess(error);
      return { ok: false, text: "Cannot verify the requested measurements." };
    }
  };
}

const count = (n: number, label: string) => `${n} ${label}${n === 1 ? "" : "s"}`;

const textAt = (path: string) => readFile(path, "utf8").then(s => s.trim(), () => "");
const filesAt = (path: string) => readdir(path).catch(() => [] as string[]);

/** Only fixed OS counters. Never run a command inside an app to query its GPU. */
async function sensors() {
  const temperatures: number[] = [];
  for (const chip of (await filesAt("/sys/class/hwmon")).filter(name => /^hwmon\d+$/.test(name))) {
    const root = "/sys/class/hwmon/" + chip;
    if (!/^(coretemp|k10temp|zenpower|cpu[-_]?thermal|soc[-_]?thermal|x86_pkg_temp)$/i.test(await textAt(root + "/name"))) continue;
    for (const file of (await filesAt(root)).filter(name => /^temp\d+_input$/.test(name))) {
      const value = Number(await textAt(root + "/" + file));
      if (value > 0 && value < 125_000) temperatures.push(value);
    }
  }
  const cards: string[] = [];
  for (const card of (await filesAt("/sys/class/drm")).filter(name => /^card\d+$/.test(name))) {
    const root = "/sys/class/drm/" + card + "/device/";
    const busy = await textAt(root + "gpu_busy_percent");
    if (/^\d+$/.test(busy) && Number(busy) <= 100) cards.push(`${card} ${busy}% busy`);
  }
  for (const card of (await filesAt("/proc/driver/nvidia/gpus")).filter(name => /^[a-f0-9:.]+$/i.test(name))) {
    const info = await textAt("/proc/driver/nvidia/gpus/" + card + "/information");
    const model = /^Model:\s*([^\r\n]+)/m.exec(info)?.[1]?.trim();
    if (model) cards.push(model.slice(0, 100));
  }
  return [
    "Processor temperature " + (temperatures.length ? `${Math.round(Math.max(...temperatures) / 1000)} °C` : "unknown"),
    "Graphics " + (cards.join(", ") || "unknown"),
  ];
}

function cpuTicks() {
  const cores = cpus();
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
  return { cores: cores.length, total: sum(cores.flatMap(c => Object.values(c.times))), idle: sum(cores.map(c => c.times.idle)) };
}

async function processor(signal: AbortSignal) {
  const first = cpuTicks();
  await delay(150, undefined, { signal });
  const last = cpuTicks();
  const elapsed = last.total - first.total;
  const idle = last.idle - first.idle;
  if (!last.cores || last.cores !== first.cores || elapsed <= 0 || idle < 0 || idle > elapsed) return "Processor usage unknown";
  return `Processor ${Math.round((elapsed - idle) / elapsed * 100)}% busy across ${last.cores} logical cores`;
}

async function capacity() {
  const stats = await statfs(process.cwd()).catch(() => null);
  const disk = stats && stats.blocks > 0 && stats.bsize > 0 && stats.bavail >= 0
    ? { available: stats.bavail * stats.bsize, total: (stats.blocks - stats.bfree + stats.bavail) * stats.bsize } : null;
  const total = totalmem();
  // Linux free memory excludes reclaimable page cache. Use MemAvailable where available.
  const mem = await textAt("/proc/meminfo");
  const available = Number(/^MemAvailable:\s+(\d+) kB/m.exec(mem)?.[1]) * 1024;
  const free = Number.isFinite(available) && available <= total ? available : freemem();
  return { disk, memory: total > 0 && free >= 0 && free <= total ? { available: free, total } : null };
}

const usage = (resource: { available: number; total: number } | null) => resource
  ? `${bytes(resource.total - resource.available)} of ${bytes(resource.total)} in use, ${bytes(resource.available)} available` : "unknown";

async function measure({ local, node, service }: Selected, details: "disk" | "memory") {
  if (!local) return null;
  if (details === "disk") {
    const { usage, usageAvailable } = await readServiceVolumes(service);
    return usageAvailable ? totalVolumeUsage(usage) : null;
  }
  const stats = await readServiceStats(node.appName, new Set([node.appName]));
  return stats.status === "not-running" ? 0 : stats.sample?.memUsed ?? null;
}

async function topConsumers(ctx: ToolContext, details: "disk" | "memory") {
  const rows = await selected(ctx);
  const sizes = await Promise.all(rows.map(async row => ({
    name: row.node.name,
    size: await measure(row, details).catch(error => { rethrowAccess(error); return null; }),
  })));
  const known = sizes.filter(row => row.size !== null).sort((a, b) => (b.size ?? 0) - (a.size ?? 0));
  return [
    details === "disk" ? "Largest visible Docker volumes by app (shared volumes may appear twice)" : "Largest visible apps by memory",
    ...known.slice(0, 8).map(row => `- ${row.name} uses ${bytes(row.size)}`),
    ...(known.length < rows.length ? [`Usage unknown for ${count(rows.length - known.length, "app")}.`] : []),
    ...(!rows.length ? ["No apps in scope."] : []),
  ];
}

async function websites(ctx: ToolContext) {
  if (!ctx.snapshot.services.some(node => node.domains.length)) return [];
  const addresses = (await selected(ctx)).flatMap(({ service, node }) => {
    if (service.kind === "database") return [];
    const serviceType = service.kind;
    return service.domains.filter(domain => node.domains.includes(domain.host) && publicDomainUrl(domain))
      .map(domain => ({ domain, serviceType, node }));
  });
  // The dashboard checker bounds each network request and never follows redirects.
  const checks = await Promise.all(addresses.slice(0, 8).map(async ({ node, domain, serviceType }) => {
    ctx.signal.throwIfAborted();
    const target = await resolveOwnedDomain({ serviceType, serviceId: node.serviceId, domainId: domain.domainId },
      request, process.env.SWITCHYARD_HOST_IP);
    if (!target || target.host !== domain.host || target.https !== domain.https || target.path !== domain.path) forbidden();
    ctx.signal.throwIfAborted();
    const status = await checkDomainStatus(target).catch(() => null);
    const label = `${node.name} (${domain.host})`;
    if (!status || status.reachability.blockedAddress) return `${label} availability unknown.`;
    return status.level === "ok" ? "" : `${label} ${status.reasons.join(", ")}.`;
  }));
  if (addresses.length > checks.length) checks.push(`Additional addresses left unchecked: ${addresses.length - checks.length}.`);
  return checks;
}

export const machineTools: ToolHandlers = {
  machine_status: read(async ({ details }, ctx) => {
    if (details !== undefined && details !== "memory" && details !== "disk") throw new AgentError(400, "Choose memory or disk.");
    const [cpu, { memory, disk }, hardware, consumers] = await Promise.all([
      processor(ctx.signal), capacity(), sensors(), details ? topConsumers(ctx, details) : [],
    ]);
    ctx.signal.throwIfAborted();
    return { ok: true, text: ctx.redact([
      "Resources visible to the dashboard server (possibly a virtual machine).",
      cpu, "Memory " + usage(memory), "Dashboard filesystem " + usage(disk),
      ...hardware, `Uptime ${Math.floor(uptime())} seconds`, ...consumers,
    ].join("\n")) };
  }),

  open_problems: read(async (_, ctx) => {
    const [{ disk, memory }, checks] = await Promise.all([capacity(), websites(ctx)]);
    ctx.signal.throwIfAborted();
    const problems = ctx.snapshot.services.flatMap(node => {
      const reasons: string[] = [];
      if (node.health === "not-running") reasons.push("not running");
      if (node.health === "degraded") reasons.push("degraded");
      if (node.health === "checking") reasons.push("still starting");
      if (node.health === "unavailable") reasons.push("runtime health unknown");
      if (node.status === "error" || node.deployments[0]?.status === "error") reasons.push("last deployment failed");
      return reasons.length ? [`${node.name} is reporting ${reasons.join(", ")}.`] : [];
    });
    if (!disk || disk.available < disk.total * 0.1) problems.push(disk ? "Low disk space. " + usage(disk) : "Disk space unknown.");
    if (!memory || memory.available < memory.total * 0.05) problems.push(memory ? "Low memory. " + usage(memory) : "Memory usage unknown.");
    problems.push(...checks.filter(Boolean));
    const scope = `${count(ctx.snapshot.services.length, "visible app")}, ${count(Math.min(checks.length, 8), "website check")}.`;
    return { ok: true, text: ctx.redact([scope, ...(problems.length ? problems : ["No problems detected in these checks."])].join("\n")) };
  }),

  wall_project: wallProject,
};
