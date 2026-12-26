import "server-only";

import { isIPv6 } from "node:net";

import { request } from "./dokploy";
import {
  isHostIpv4,
  isPrivateIpv4,
  parseAutoDomainHost,
  replaceAutoDomainIp,
  type AutoDomainChange,
  type AutoDomainStatus,
} from "./auto-domains";

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid workspace response");
  }
  return value as Record<string, unknown>;
}

function rows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error("Invalid workspace response");
  return value.map(record);
}

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[\w-]{1,128}$/.test(value);
}

function trpcValue(value: unknown): unknown {
  return record(record(record(value).result).data).json;
}

/**
 * These reads use the caller's session, never the collector/admin fallback.
 * Each call re-reads project membership before requesting service details.
 */
export async function getAutoDomainStatus(): Promise<AutoDomainStatus> {
  return inspectAutoDomains(new Set());
}

async function inspectAutoDomains(retryDomainIds: ReadonlySet<string>): Promise<AutoDomainStatus> {
  const projects = rows(await request("project.all"));
  const rawIp = process.env.SWITCHYARD_HOST_IP?.trim() ?? "";
  const currentIp = isHostIpv4(rawIp) ? rawIp : null;
  const status: AutoDomainStatus = {
    currentIp, dokployIp: null, dokployIpStale: false,
    embeddedIps: [], staleCount: 0, domains: [],
  };
  if (!currentIp) return status;

  // Official Dokploy v0.30.10 settings.getIp returns only the main server IP.
  // Use its tRPC transport, as with domainHttpsConfigured, and discard all
  // settings response data except this public address.
  const setting = trpcValue(await request("trpc/settings.getIp"));
  if (typeof setting !== "string") throw new Error("Invalid server IP response");
  status.dokployIp = isHostIpv4(setting.trim()) ? setting.trim() : null;
  // A private address never replaces the public one that Dokploy knows, here or in a link.
  const knowsPublicIp = isIPv6(setting.trim()) || (status.dokployIp !== null && !isPrivateIpv4(status.dokployIp));
  status.dokployIpStale = status.dokployIp !== currentIp && !(isPrivateIpv4(currentIp) && knowsPublicIp);

  const embeddedIps = new Set<string>();
  const seenServices = new Set<string>();
  const seenDomains = new Set<string>();
  for (const project of projects) {
    for (const environment of rows(project.environments)) {
      for (const serviceType of ["application", "compose"] as const) {
        const idKey = `${serviceType}Id`;
        const otherIdKey = serviceType === "application" ? "composeId" : "applicationId";
        for (const summary of rows(environment[serviceType === "application" ? "applications" : "compose"] ?? [])) {
          const serviceId = summary[idKey];
          if (!validId(serviceId)) throw new Error("Invalid service response");
          if (summary.serverId != null || seenServices.has(`${serviceType}:${serviceId}`)) continue;
          seenServices.add(`${serviceType}:${serviceId}`);
          const service = record(await request(`${serviceType}.one?${idKey}=${encodeURIComponent(serviceId)}`));
          if (service[idKey] !== serviceId) throw new Error("Invalid service response");
          // A remote service's IP is unrelated to the dashboard host's IP.
          if (service.serverId != null) continue;
          const appName = typeof service.appName === "string" ? service.appName : undefined;
          for (const domain of rows(service.domains ?? [])) {
            if (domain[idKey] != null && domain[idKey] !== serviceId) continue;
            if (domain[otherIdKey] != null || domain.previewDeploymentId != null) continue;
            if (!validId(domain.domainId) || typeof domain.host !== "string") {
              throw new Error("Invalid domain response");
            }
            if (seenDomains.has(domain.domainId)) continue;
            seenDomains.add(domain.domainId);
            const parsed = parseAutoDomainHost(domain.host, appName);
            if (!parsed) continue;
            embeddedIps.add(parsed.ip);
            const newHost = replaceAutoDomainIp(domain.host, currentIp, appName);
            if (!newHost || (newHost === domain.host && !retryDomainIds.has(domain.domainId))) continue;
            const serviceName = typeof service.name === "string" && service.name.trim()
              ? service.name : appName;
            status.domains.push({ serviceType, serviceId, ...(serviceName ? { serviceName } : {}), domainId: domain.domainId,
              host: domain.host, newHost, oldIp: parsed.ip });
          }
        }
      }
    }
  }
  status.embeddedIps = [...embeddedIps].sort();
  status.staleCount = status.domains.length;
  return status;
}

export interface AutoDomainRepairProgress {
  updated: number;
  serverIpUpdated: boolean;
  composeNeedsDeploy: string[];
  failedDomainIds: string[];
}

/** Called only by the explicit repair action; never by status/render paths. */
export async function repairAutoDomains(progress: AutoDomainRepairProgress, retryDomainIds: unknown = []): Promise<void> {
  if (!Array.isArray(retryDomainIds) || retryDomainIds.length > 1000 || !retryDomainIds.every(validId)) {
    throw new Error("Invalid retry domain IDs");
  }
  // Never trust a stale browser snapshot, host, domain ID or supplied IP.
  const status = await inspectAutoDomains(new Set(retryDomainIds));
  if (!status.currentIp) throw new Error("Current host IP unavailable");
  if (status.dokployIpStale) {
    // settings.updateServerIp is adminProcedure; Dokploy enforces admin access.
    // https://github.com/Dokploy/dokploy/blob/v0.30.10/apps/dokploy/server/api/routers/settings.ts
    trpcValue(await request("trpc/settings.updateServerIp", {
      method: "POST", body: { json: { serverIp: status.currentIp } },
    }));
    progress.serverIpUpdated = true;
  }
  for (const domain of status.domains) {
    try {
      if (!await updateAutoDomain(domain, status.currentIp)) continue;
    } catch (error) {
      // Dokploy can save a host and then fail while applying Traefik. Retain
      // only its ID so a later explicit retry reauthorizes and reapplies even
      // when the stored host already has the current IP.
      progress.failedDomainIds.push(domain.domainId);
      if (domain.serviceType === "compose" && !progress.composeNeedsDeploy.includes(domain.serviceId)) {
        progress.composeNeedsDeploy.push(domain.serviceId);
      }
      throw error;
    }
    progress.updated++;
    // Compose routing lives in container labels. Dokploy's domain.update does
    // not apply those labels, and compose.redeploy may rebuild images or run a
    // custom command. Require a separate, visible deploy instead of silently
    // doing that during a URL repair. Retain these IDs on partial failures.
    if (domain.serviceType === "compose" && !progress.composeNeedsDeploy.includes(domain.serviceId)) {
      progress.composeNeedsDeploy.push(domain.serviceId);
    }
  }
}

async function updateAutoDomain(domain: AutoDomainChange, currentIp: string): Promise<boolean> {
  // The scan proved project membership. Re-read that authorized service again
  // immediately before each write so an intervening custom-domain edit, move
  // to a remote server or deletion is not overwritten by the earlier snapshot.
  const idKey = `${domain.serviceType}Id`;
  const otherIdKey = domain.serviceType === "application" ? "composeId" : "applicationId";
  const service = record(await request(`${domain.serviceType}.one?${idKey}=${encodeURIComponent(domain.serviceId)}`));
  if (service[idKey] !== domain.serviceId) throw new Error("Invalid service response");
  if (service.serverId != null) return false;
  const current = rows(service.domains ?? []).find((item) => item.domainId === domain.domainId);
  if (!current || current.host !== domain.host || current.previewDeploymentId != null ||
      current[otherIdKey] != null || (current[idKey] != null && current[idKey] !== domain.serviceId)) return false;
  const appName = typeof service.appName === "string" ? service.appName : undefined;
  const newHost = replaceAutoDomainIp(current.host as string, currentIp, appName);
  if (!newHost) return false;
  // apiUpdateDomain requires domainId and host, leaving other fields optional.
  // A minimal patch preserves HTTPS, port/path, cert resolver, middleware,
  // enabled state and compose routing. Dokploy regenerates application Traefik
  // configuration in this API, rather than us editing its database/files.
  // https://github.com/Dokploy/dokploy/blob/v0.30.10/apps/dokploy/server/api/routers/domain.ts
  await request("domain.update", {
    method: "POST", body: { domainId: domain.domainId, host: newHost },
  });
  return true;
}
