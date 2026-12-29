import "server-only";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadWorkspace } from "@/lib/dokploy";
import { exclusive, metadataDirectory, writeMetadata } from "@/lib/metadata-file";
import { serviceRedactor } from "@/lib/platform/service-redaction";
import { publicDomainUrl } from "@/lib/service-public-url";
import { teams, type SiteAccess, type SiteProject, type SiteUpdate } from "./directory";
import { safeSitePath } from "./domains";
import { PublisherError, validId } from "./validation";

function parseUpdate(value: unknown): SiteUpdate {
  const invalid = () => new PublisherError("Choose a site, visibility and valid teams.");
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype ||
      Object.keys(value).length !== 3) throw invalid();
  const { id, visibility, teams: selected } = value as Record<string, unknown>;
  if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id) ||
      (visibility !== "public" && visibility !== "restricted" && visibility !== "private") ||
      !Array.isArray(selected) || selected.length > teams.length || new Set(selected).size !== selected.length ||
      selected.some(team => !teams.includes(team)) || (visibility === "restricted") !== (selected.length > 0)) {
    throw invalid();
  }
  return { id, visibility, teams: teams.filter(team => selected.includes(team)) };
}

const fileFor = (id: string) => join(/*turbopackIgnore: true*/ metadataDirectory("site-access"), id + ".json");

async function readAccess(id: string, fallback: SiteAccess): Promise<SiteAccess> {
  try {
    const stored = parseUpdate(JSON.parse(await readFile(/*turbopackIgnore: true*/ fileFor(id), "utf8")));
    if (stored.id !== id) throw new Error();
    return { visibility: stored.visibility, teams: stored.teams };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw new PublisherError("Could not read site access plans. Check dashboard storage.", 503);
  }
}

// Only project currently visible bindings. Never accept hosts, project IDs or
// organization scope from the browser. Moving a site gives it a fresh identity.
async function bindings(organizationId: string, includeSettings = false) {
  const { services, projects } = await loadWorkspace({ includeRuntime: false });
  const directory = new Map<string, SiteProject>();
  const ambiguous = () => new PublisherError("Could not verify the project sites. Refresh the workspace.", 409);
  for (const { projectId, name } of projects) {
    if (!validId(projectId) || directory.has(projectId)) throw ambiguous();
    directory.set(projectId, { id: projectId, name: name.trim().slice(0, 128) || "Project", sites: [] });
  }
  const seen = new Set<string>();
  for (const service of services) {
    if (service.kind !== "application" && service.kind !== "compose") continue;
    const project = directory.get(service.projectId);
    if (!project || !validId(service.environmentId) || !validId(service.id) || seen.has(service.id)) throw ambiguous();
    seen.add(service.id);
    const redact = serviceRedactor(service);
    project.name = redact(project.name).trim() || "Project";
    const domains = new Set<string>();
    for (const domain of service.domains) {
      if (!validId(domain.domainId)) continue;
      if (domains.has(domain.domainId)) throw ambiguous();
      domains.add(domain.domainId);
      // Browser links may include LAN sites. Server probes still require targetUrl().
      const url = safeSitePath(domain) && publicDomainUrl(domain);
      if (!url || redact(url) !== url) continue;
      const id = createHash("sha256").update(JSON.stringify([
        process.env.DOKPLOY_URL ?? "", organizationId, project.id, service.environmentId,
        service.kind, service.id, domain.domainId, url,
      ])).digest("hex");
      const label = service.kind === "compose" && domain.serviceName
        ? service.name + " · " + domain.serviceName : service.name;
      const basicAuth = service.kind === "application" && !!service.security?.length;
      project.sites.push({
        id, url, name: redact(label).trim().slice(0, 128) || "Website",
        access: { visibility: basicAuth ? "private" : "public", teams: [] },
        ...(includeSettings && service.kind === "application" && { application: { id: service.id, basicAuth } }),
      });
    }
  }
  return [...directory.values()];
}

export async function listSites(organizationId: string, canManage: boolean) {
  const projects = await bindings(organizationId, canManage);
  await Promise.all(projects.flatMap(project => project.sites.map(async site => {
    site.access = await readAccess(site.id, site.access);
  })));
  return projects;
}

export async function saveSiteAccess(organizationId: string, value: unknown) {
  const update = parseUpdate(value);
  const projects = await bindings(organizationId);
  if (!projects.some(project => project.sites.some(site => site.id === update.id))) {
    throw new PublisherError("That site is no longer available. Refresh the directory.", 404);
  }
  const file = fileFor(update.id);
  try {
    await exclusive(file, () => writeMetadata(file, update));
  } catch {
    throw new PublisherError("Could not save the access plan. Check dashboard storage.", 503);
  }
  return update;
}
