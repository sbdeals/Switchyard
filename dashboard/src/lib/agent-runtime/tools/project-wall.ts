import "server-only";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import Docker from "dockerode";
import { load } from "js-yaml";
import { unstable_rethrow } from "next/navigation";
import type { ServiceContextNode } from "../../context-graph/types";
import { request } from "../../dokploy";
import { getProjectSettings } from "../../project-settings-server";
import { projectResources } from "../../project-settings";
import { canAdministerWorkspace } from "../../workspace-access";
import { AgentError, conflict, forbidden } from "../errors";
import type { ToolContext, ToolHandler, ToolInput } from "./contract";

const shared = "dokploy-network";
const reserved = /^(?:tasks\.)?(?:dokploy|switchyard)(?:$|-)/i;
const managedName = (kind: "wall" | "stack", id: string) =>
  `switchyard-${kind}-${id}${/[-_]0*$/.test(id) ? "0" : ""}`;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const busy = new Set<string>();

function unsupported(): never {
  throw new AgentError(409, "Project isolation needs local services with standard Dokploy networks. Check custom networks, remote services and Compose settings.");
}

interface Mapping {
  serviceName: string;
  networkIds: string[];
  detachDokployNetwork: boolean;
  attachDokployNetwork: boolean;
}
interface Detail {
  [key: string]: unknown;
  appName: string;
  environmentId: string;
  environment?: { projectId?: string; environmentId?: string };
  networkIds?: string[] | null;
  detachDokployNetwork?: boolean | null;
  networkSwarm?: unknown[] | null;
  serviceNetworks?: Mapping[] | null;
  composeFile?: string;
  domains?: { serviceName?: string }[];
}
interface Part {
  name: string;
  joins: boolean;
  inner: boolean;
  manual: boolean;
}
interface App {
  node: ServiceContextNode;
  type: string;
  parts: Part[];
  policy: { serviceNetworks: Mapping[] } | { networkIds: string[]; detachDokployNetwork: boolean };
  routed: boolean;
}
interface Network {
  name: string;
  dockerId: string;
  dokployId: string;
}
interface Live {
  app: App;
  part: Part;
  swarm?: Docker.Service;
  container?: Docker.ContainerInfo;
  on: string[];
}
interface Plan {
  apps: App[];
  live: Live[];
  routers: Docker.ContainerInfo[];
  nets: Map<string, Network>;
  wall: string;
  walled: boolean;
}

/** Credentials, full service specs, and Compose text never enter the approval. */
function fingerprint(plan: Plan, created: string[] = []) {
  return digest([plan.wall, plan.walled, [...plan.nets.values()].filter(n => !created.includes(n.name)),
    plan.apps.map(({ node, policy, parts, routed }) => [node.serviceId, node.appName, policy, parts, routed]),
    plan.live.map(l => [l.swarm?.ID ?? l.container?.Id, l.app.node.serviceId, l.part.name,
      l.swarm?.Version?.Index, l.container?.State, l.on]).sort(),
    plan.routers.map(c => [c.Id, onContainer(c).filter(n => plan.nets.has(n))]).sort()]);
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** Keep internal-only Compose parts private. Dokploy's explicit network settings
 * replace its automatic default network, so multi-part stacks need their own too. */
function composeParts(detail: Detail, mappings: Mapping[], wallId?: string) {
  if (detail.sourceType !== "raw" || !detail.composeFile || detail.composeFile.length > 1_000_000) unsupported();
  const doc = load(detail.composeFile);
  if (!record(doc) || !record(doc.services) || doc.include || doc.extends) unsupported();
  const networks = doc.networks ?? {};
  if (!record(networks) || Object.entries(networks).some(([name, value]) =>
    name !== shared || !record(value) || value.external !== true || value.name && value.name !== shared)) unsupported();
  const parts = Object.entries(doc.services).map(([name, spec]) => {
    if (!/^[\w.-]{1,128}$/.test(name) || reserved.test(name) || !record(spec) || spec.privileged ||
        spec.network_mode || spec.extends || spec.container_name || spec.hostname) unsupported();
    const keys = spec.networks ?? ["default"];
    if (!Array.isArray(keys) || keys.some(key => key !== "default" && key !== shared)) unsupported();
    const routed = detail.domains?.some(d => d.serviceName === name) ?? false;
    const mapping = mappings.find(m => m.serviceName === name);
    const manual = !routed && !keys.includes(shared) && !!(mapping?.attachDokployNetwork ||
      wallId && mapping?.networkIds.includes(wallId));
    const joins = routed || manual || keys.includes(shared);
    if (detail.isolatedDeployment && joins) unsupported();
    return { name, joins, inner: routed || keys.includes("default"), manual };
  });
  if (!parts.length || mappings.some(m => !parts.some(p => p.name === m.serviceName)) ||
      detail.domains?.some(d => !parts.some(p => p.name === d.serviceName))) unsupported();
  if (!parts.some(p => p.joins) || parts.filter(p => p.inner).length < 2) {
    for (const part of parts) part.inner = false;
  }
  return parts.sort((a, b) => a.name.localeCompare(b.name));
}

async function settings(node: ServiceContextNode, ctx: ToolContext, nets: Map<string, Network>, wall: string): Promise<App> {
  const type = node.engine ?? node.kind;
  const key = type + "Id";
  const detail = await request<Detail>(`${type}.one?${key}=${encodeURIComponent(node.serviceId)}`, { signal: ctx.signal });
  if (detail[key] !== node.serviceId || detail.appName !== node.appName || detail.environmentId !== node.environmentId ||
      [detail.projectId, detail.environment?.projectId].some(id => id !== undefined && id !== ctx.projectId) ||
      (detail.environment?.environmentId !== undefined && detail.environment.environmentId !== node.environmentId)) forbidden();
  if (detail.serverId !== null || detail.networkSwarm?.length) unsupported();
  if (detail.applicationStatus === "running" || detail.composeStatus === "running") {
    throw new AgentError(409, "Wait for the current deployment to finish before changing networks.");
  }
  const wallId = nets.get(wall)?.dokployId;
  const routed = !!detail.domains?.length;
  if (node.kind === "compose") {
    const stackId = nets.get(managedName("stack", node.serviceId))?.dokployId;
    const serviceNetworks = (detail.serviceNetworks ?? []).map(m => {
      if (m.networkIds.some(id => !id || (id !== wallId && id !== stackId))) unsupported();
      return { serviceName: m.serviceName, networkIds: m.networkIds.slice().sort(),
        detachDokployNetwork: !!m.detachDokployNetwork, attachDokployNetwork: !!m.attachDokployNetwork };
    }).sort((a, b) => a.serviceName.localeCompare(b.serviceName));
    const parts = composeParts(detail, serviceNetworks, wallId);
    return { node, type, parts, routed, policy: { serviceNetworks } };
  }
  const networkIds = detail.networkIds ?? [];
  if (networkIds.some(id => !id || id !== wallId) || (detail.detachDokployNetwork && !networkIds.length)) unsupported();
  const policy = { networkIds, detachDokployNetwork: !!detail.detachDokployNetwork };
  return { node, type, parts: [{ name: node.appName, joins: true, inner: false, manual: false }], policy, routed };
}

function desired(app: App, plan: Plan) {
  const wallId = plan.nets.get(plan.wall)?.dokployId;
  if (plan.walled && !wallId) conflict();
  if (app.node.kind !== "compose") return { networkIds: plan.walled ? [wallId] : [], detachDokployNetwork: plan.walled };
  const stackId = plan.nets.get(managedName("stack", app.node.serviceId))?.dokployId;
  const serviceNetworks = app.parts.filter(p => plan.walled ? p.joins || p.inner : p.manual).map(p => {
    if (plan.walled && p.inner && !stackId) conflict();
    return {
      serviceName: p.name,
      networkIds: plan.walled ? [...(p.joins ? [wallId!] : []), ...(p.inner ? [stackId!] : [])].sort() : [],
      detachDokployNetwork: plan.walled, attachDokployNetwork: !plan.walled && p.manual,
    };
  });
  return { serviceNetworks };
}

function attachments(service: Docker.Service) {
  return service.Spec?.TaskTemplate?.Networks ?? service.Spec?.Networks ?? [];
}

const onContainer = (c: Docker.ContainerInfo) => Object.keys(c.NetworkSettings.Networks).sort();
const isRouter = (c: Docker.ContainerInfo) => c.State === "running" &&
  c.Names.some(n => /^\/(?:dokploy|switchyard)-traefik$/.test(n)) &&
  /^(?:docker\.io\/)?(?:library\/)?traefik(?:[:@]|$)/.test(c.Image) &&
  !c.Labels["com.docker.compose.project"] && !c.Labels["com.docker.swarm.service.name"];

async function inventory(ctx: ToolContext) {
  const project = await getProjectSettings(ctx.projectId);
  if (!project.canDelete || project.projectId !== ctx.projectId || project.name !== ctx.projectName) forbidden();
  if (ctx.environmentId !== undefined && (project.environments.length !== 1 ||
      project.environments[0].environmentId !== ctx.environmentId)) {
    throw new AgentError(409, "Choose the whole project to change networking across environments.");
  }
  const resources = projectResources(project);
  const nodes = ctx.snapshot.services;
  if (!nodes.length) throw new AgentError(409, "The project has no apps to move.");
  if (nodes.length !== resources.length || new Set(nodes.map(n => n.appName)).size !== nodes.length) forbidden();
  for (const node of nodes) {
    if (!node.appName || reserved.test(node.appName) || !/^[\w.-]+$/.test(node.appName) ||
        resources.filter(r => r.id === node.serviceId && r.environmentId === node.environmentId &&
          r.kind === (node.engine ?? node.kind) && r.appName === node.appName).length !== 1) forbidden();
  }
  return nodes;
}

async function planFor(input: ToolInput, ctx: ToolContext, docker: Docker): Promise<Plan> {
  const { project, walled } = input;
  ctx.signal.throwIfAborted();
  if (!ctx.actorId || !ctx.organizationId || !canAdministerWorkspace(ctx.role) || ctx.snapshot.scope.projectId !== ctx.projectId ||
      ctx.snapshot.scope.environmentId !== ctx.environmentId || !/^[\w-]{1,128}$/.test(ctx.projectId) ||
      !project || (project !== ctx.projectId && project !== ctx.projectName)) forbidden();
  if (typeof walled !== "boolean") throw new AgentError(400, "Choose whether to enable project isolation.");
  const nodes = await inventory(ctx);
  const wall = managedName("wall", ctx.projectId);
  const names = [shared, wall, ...nodes.filter(n => n.kind === "compose").map(n => managedName("stack", n.serviceId))];
  const signal = ctx.signal;
  const [saved, networks, services, containers] = await Promise.all([
    request<{ networkId: string; name: string; serverId?: string | null }[]>("network.all", { signal }),
    docker.listNetworks({ abortSignal: signal }), docker.listServices({ status: true, abortSignal: signal }),
    docker.listContainers({ all: true, abortSignal: signal }),
  ]);
  const nets = new Map<string, Network>();
  for (const name of names) {
    const rows = saved.filter(n => !n.serverId && n.name === name);
    const found = networks.filter(n => n.Name === name);
    if (name !== shared && !rows.length && !found.length) continue;
    if (found.length !== 1 || rows.length > 1 || (name !== shared && !rows[0]?.networkId) ||
        found[0].Driver !== "overlay" || found[0].Scope !== "swarm" || !found[0].Attachable ||
        found[0].Internal || found[0].Ingress || !found[0].Id) unsupported();
    nets.set(name, { name, dockerId: found[0].Id, dokployId: rows[0]?.networkId ?? "" });
  }

  const apps = await Promise.all(nodes.map(node => settings(node, ctx, nets, wall)));
  const routers = containers.filter(isRouter);
  if (apps.some(a => a.routed) && !routers.length) {
    throw new AgentError(409, "Cannot verify the local router for this project's websites.");
  }
  const live: Live[] = [];
  const actualName = (id?: string) => networks.find(net => net.Id === id)?.Name ?? id ?? "";
  const ownedSwarm = new Map<string, string>();
  for (const swarm of services) {
    const stack = swarm.Spec?.Labels?.["com.docker.stack.namespace"];
    const app = apps.find(a => a.node.appName === (stack ?? swarm.Spec?.Name));
    const on = attachments(swarm).map(net => actualName(net.Target)).sort();
    if (!app) {
      if (on.some(name => name !== shared && nets.has(name))) unsupported();
      continue;
    }
    const part = app.parts.find(p => (stack ? `${stack}_${p.name}` : p.name) === swarm.Spec?.Name);
    if (!part || !!stack !== (app.node.kind === "compose") || !swarm.ID || !swarm.Spec?.TaskTemplate ||
        !Number.isSafeInteger(swarm.Version?.Index) || !swarm.ServiceStatus ||
        swarm.ServiceStatus.DesiredTasks !== swarm.ServiceStatus.RunningTasks ||
        (swarm.UpdateStatus?.State && !["completed", "rollback_completed"].includes(swarm.UpdateStatus.State))) unsupported();
    ownedSwarm.set(swarm.ID, swarm.Spec.Name!);
    live.push({ app, part, swarm, on });
  }
  const taskIds = containers.some(c => ownedSwarm.has(c.Labels["com.docker.swarm.service.id"]))
    ? new Set((await docker.listContainers({ all: true, filters: { "is-task": ["true"] }, abortSignal: signal })).map(c => c.Id))
    : new Set<string>();
  for (const container of containers) {
    const on = onContainer(container);
    if (on.some(name => nets.has(name) &&
        container.NetworkSettings.Networks[name].NetworkID !== nets.get(name)?.dockerId &&
        container.State === "running")) unsupported();
    if (isRouter(container)) continue;
    const service = ownedSwarm.get(container.Labels["com.docker.swarm.service.id"]);
    if (service && taskIds.has(container.Id) && service === container.Labels["com.docker.swarm.service.name"]) continue;
    const app = apps.find(a => a.node.appName === container.Labels["com.docker.compose.project"]);
    if (!app) {
      if (on.some(name => name !== shared && nets.has(name))) unsupported();
      continue;
    }
    const part = app.parts.find(p => p.name === container.Labels["com.docker.compose.service"]);
    if (app.node.kind !== "compose" || !part || !container.Id || container.Labels["com.docker.swarm.service.name"] ||
        !container.Names.some(name => name.startsWith("/" + app.node.appName + "-") || name.startsWith("/" + app.node.appName + "_"))) unsupported();
    live.push({ app, part, container, on });
  }
  for (const { app, part, on } of live) {
    const meeting = on.filter(name => name === shared || name === wall);
    if (part.joins !== !!meeting.length) unsupported();
    for (const name of on.filter(name => !meeting.includes(name))) {
      const labels = networks.find(n => n.Name === name)?.Labels;
      if (app.node.kind !== "compose" || (name !== managedName("stack", app.node.serviceId) &&
          labels?.["com.docker.compose.project"] !== app.node.appName && labels?.["com.docker.stack.namespace"] !== app.node.appName)) unsupported();
    }
  }
  for (const app of apps) {
    if (!live.some(l => l.app === app) && app.node.status !== "idle" && app.node.health !== "not-running") unsupported();
  }
  return { apps, live, routers, nets, wall, walled };
}

function engine() {
  return new Docker({ socketPath: process.env.DOCKER_SOCKET ?? "/var/run/docker.sock", timeout: 12_000 });
}

function propagate(error: unknown, ctx: ToolContext) {
  ctx.signal.throwIfAborted();
  unstable_rethrow(error);
  if (error instanceof AgentError) throw error;
  if (error && typeof error === "object" && "status" in error && (error.status === 401 || error.status === 403)) forbidden();
}

export async function wallFingerprint(input: ToolInput, ctx: ToolContext) {
  try {
    return fingerprint(await planFor(input, ctx, engine()));
  } catch (error) {
    propagate(error, ctx);
    throw new AgentError(409, "Cannot verify the project and its current Docker networks. No changes made.");
  }
}

/** Docker will reject a stale service version. Keep the full spec in the request
 * body only. Never deploy unrelated pending changes to move a network. */
async function moveSwarm(docker: Docker, row: Live, from: Network, to: Network, signal: AbortSignal, keepOld = false) {
  const service = row.swarm!;
  const spec = service.Spec!;
  const old = attachments(service);
  const moved = old.find(n => n.Target === from.dockerId || n.Target === from.name);
  if (!moved) conflict();
  const networks = keepOld ? [...old] : old.filter(n => n !== moved);
  if (!row.on.includes(to.name)) networks.push({ ...moved, Target: to.dockerId });
  await docker.getService(service.ID).update({
    abortSignal: signal, _query: { version: service.Version!.Index },
    _body: { ...spec, Networks: undefined, TaskTemplate: { ...spec.TaskTemplate, Networks: networks } },
  });
  for (let attempt = 0; attempt < 60; attempt++) {
    signal.throwIfAborted();
    const current = (await docker.listServices({ status: true, filters: { id: [service.ID] }, abortSignal: signal }))
      .find(s => s.ID === service.ID && s.Spec?.Name === spec.Name);
    if (!current || current.UpdateStatus?.State?.startsWith("rollback") || current.UpdateStatus?.State === "paused") break;
    if ((current.Version?.Index ?? 0) > service.Version!.Index! &&
        (current.UpdateStatus?.State === "completed" || service.ServiceStatus!.DesiredTasks === 0) &&
        current.ServiceStatus?.RunningTasks === service.ServiceStatus!.DesiredTasks &&
        attachments(current).some(n => n.Target === to.dockerId) &&
        attachments(current).some(n => n.Target === from.dockerId || n.Target === from.name) === keepOld) {
      row.swarm = current;
      if (!row.on.includes(to.name)) row.on.push(to.name);
      return;
    }
    await delay(1_000, undefined, { signal });
  }
  throw new Error("Migration unverified");
}

async function apply(input: ToolInput, ctx: ToolContext, docker: Docker, reviewed: Plan) {
  const signal = ctx.signal;
  let plan = reviewed;
  if (!plan.apps.some(a => a.parts.some(p => p.joins))) {
    return { ok: true, text: "These Compose stacks use only their own networks. No shared app connections to move." };
  }
  const destination = plan.walled ? plan.wall : shared;
  const required = [destination, ...plan.apps.filter(a => plan.walled && a.parts.some(p => p.inner))
    .map(a => managedName("stack", a.node.serviceId))];
  const missing = required.filter(name => !plan.nets.has(name));
  for (const name of missing) {
    signal.throwIfAborted();
    await request("network.create", { method: "POST", body: { name, driver: "overlay", attachable: true }, signal });
  }
  if (missing.length) {
    plan = await planFor(input, ctx, docker);
    // Verify that creating the overlays was the only change since review.
    if (missing.some(name => !plan.nets.has(name)) || fingerprint(plan, missing) !== ctx.expectedStamp) conflict();
  }
  const to = plan.nets.get(destination)!;
  const from = plan.nets.get(plan.walled ? shared : plan.wall);

  for (const app of plan.apps) {
    signal.throwIfAborted();
    const next = desired(app, plan);
    if (isDeepStrictEqual(app.policy, next)) continue;
    const before = await settings(app.node, ctx, plan.nets, plan.wall);
    if (!isDeepStrictEqual(before, app)) conflict();
    await request(app.type + ".update", {
      method: "POST", body: { [app.type + "Id"]: app.node.serviceId, ...next }, signal,
    });
    const saved = await settings(app.node, ctx, plan.nets, plan.wall);
    if (!isDeepStrictEqual(saved, { ...app, policy: next })) throw new Error("Saved policy unverified");
    app.policy = saved.policy;
  }
  // Recheck permissions and deployment state before using the local Docker socket.
  if (fingerprint(await planFor(input, ctx, docker)) !== fingerprint(plan)) conflict();
  // Attach the router and Compose parts before detaching any existing route.
  const connect = async (id: string, aliases?: string[]) => {
    signal.throwIfAborted();
    const options = { Container: id, ...(aliases && { EndpointConfig: { Aliases: aliases } }), abortSignal: signal };
    await docker.getNetwork(to.dockerId).connect(options);
  };
  for (const router of plan.routers) if (!onContainer(router).includes(destination)) await connect(router.Id);
  const moves = plan.live.filter(row => row.part.joins && from && row.on.includes(from.name));
  for (const row of moves) {
    if (row.container && !row.on.includes(destination)) await connect(row.container.Id, [row.part.name]);
  }
  const connected = await docker.listContainers({ all: true, abortSignal: signal });
  const expected = [...plan.routers, ...moves.flatMap(row => row.container ?? [])];
  if (expected.some(c => !connected.some(now => now.Id === c.Id &&
      now.NetworkSettings.Networks[destination]?.NetworkID === to.dockerId))) conflict();
  // Clients need both routes while their dependencies move. A database moves
  // only once. Wait for Swarm to finish each update before releasing a route.
  if (from && moves.length) {
    const clients = moves.filter(row => row.app.node.kind !== "database");
    const databases = moves.filter(row => row.app.node.kind === "database");
    if (moves.length > 1) {
      for (const row of clients) {
        if (!row.swarm || row.on.includes(destination) || !row.swarm.ServiceStatus?.RunningTasks) continue;
        signal.throwIfAborted();
        await moveSwarm(docker, row, from, to, signal, true);
      }
    }
    for (const row of [...databases, ...clients]) {
      // An update can take a minute. A role revocation or a new service in the
      // meantime invalidates authority to continue moving the project.
      await inventory(ctx);
      signal.throwIfAborted();
      if (row.swarm) await moveSwarm(docker, row, from, to, signal);
      else await docker.getNetwork(from.dockerId).disconnect({ Container: row.container!.Id, Force: false, abortSignal: signal });
    }
  }

  const after = await planFor(input, ctx, docker);
  const verified = after.nets.get(destination)?.dockerId === to.dockerId &&
    after.live.length === plan.live.length && after.routers.length === plan.routers.length &&
    after.routers.every(c => onContainer(c).includes(destination)) &&
    after.apps.every(app => isDeepStrictEqual(app.policy, desired(app, after))) &&
    after.live.every(row => !row.part.joins || (row.on.includes(destination) && (!from || !row.on.includes(from.name))));
  if (!verified) throw new Error("Network readback failed");
  return { ok: true, text: `Verified network settings for ${after.apps.length} app${after.apps.length === 1 ? "" : "s"} and ${after.live.length} Docker workload${after.live.length === 1 ? "" : "s"}. ` +
    (plan.walled ? "Current apps have left the shared network." : "The shared project network is enabled again.") +
    " This does not close published ports. Website availability was not checked. Recheck isolation when adding apps." };
}

export const wallProject: ToolHandler = async (input, ctx) => {
  if (!ctx.expectedStamp) conflict();
  if (busy.has(ctx.projectId)) throw new AgentError(409, "This project's networks are already changing.");
  busy.add(ctx.projectId);
  try {
    const docker = engine();
    const plan = await planFor(input, ctx, docker);
    if (ctx.expectedStamp !== fingerprint(plan)) conflict();
    try {
      return await apply(input, ctx, docker, plan);
    } catch (error) {
      ctx.signal.throwIfAborted();
      unstable_rethrow(error);
      return { ok: false, text: "The network change could not be verified. Some changes may have taken effect. Check project networks and service health before retrying." };
    }
  } catch (error) {
    propagate(error, ctx);
    return { ok: false, text: "Cannot verify the project and its current Docker networks. No changes made." };
  } finally {
    busy.delete(ctx.projectId);
  }
};
