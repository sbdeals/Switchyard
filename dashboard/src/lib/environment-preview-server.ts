import "server-only";

import { createHash } from "node:crypto";
import { readFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { ProjectNode } from "./dokploy";
import type { DuplicateOptions, DuplicateServiceType } from "./environment-duplicate";
import type { EnvironmentPreview } from "./environment-preview";
import { exclusive, metadataDirectory, writeMetadata } from "./metadata-file";

interface Scope {
  projectId: string;
  organizationId?: string;
  environmentId: string;
}

const recordSchema = z.object({
  projectId: z.string(),
  organizationId: z.string().optional(),
  environmentId: z.string(),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime().optional(),
  label: z.string().max(100).optional(),
  services: z.array(z.object({ id: z.string().min(1), kind: z.string().min(1) })).max(500),
});

function filename({ organizationId, projectId, environmentId }: Scope) {
  const key = JSON.stringify([process.env.DOKPLOY_URL ?? "", organizationId, projectId, environmentId]);
  return createHash("sha256").update(key).digest("hex") + ".json";
}

function fileFor(scope: Scope) {
  // This directory is provided by the runtime volume, including for the scheduler.
  return join(/* turbopackIgnore: true */ metadataDirectory("environment-previews"), filename(scope));
}

export async function recordPreview(
  scope: Scope, options: NonNullable<DuplicateOptions["preview"]>,
  services: { id: string; kind: DuplicateServiceType }[], createdAt: number,
) {
  const record = recordSchema.parse({
    ...scope, label: options.label, services, createdAt: new Date(createdAt).toISOString(),
    expiresAt: options.ttlHours && new Date(createdAt + options.ttlHours * 3_600_000).toISOString(),
  });
  const file = fileFor(scope);
  await exclusive(file, () => writeMetadata(file, record));
}

async function readPreview(scope: Scope) {
  const record = recordSchema.parse(JSON.parse(await readFile(/* turbopackIgnore: true */ fileFor(scope), "utf8")));
  if (scope.projectId !== record.projectId || scope.environmentId !== record.environmentId ||
      scope.organizationId !== record.organizationId) throw new Error("Preview scope changed.");
  return record;
}

/** Project the public fields only for environments in this user's fresh tree. */
export async function withEnvironmentPreviews(
  projects: ProjectNode[], tree: { projectId: string; organizationId?: string }[],
): Promise<ProjectNode[]> {
  const files = new Set(await readdir(/* turbopackIgnore: true */ metadataDirectory("environment-previews")).catch(() => []));
  if (!files.size) return projects;
  const organizations = new Map(tree.map((p) => [p.projectId, p.organizationId]));
  return Promise.all(projects.map(async (project) => ({
    ...project,
    environments: await Promise.all(project.environments.map(async (env) => {
      if (env.isDefault || env.name.trim().toLowerCase() === "production" || !organizations.has(project.projectId)) return env;
      const scope = {
        projectId: project.projectId, organizationId: organizations.get(project.projectId), environmentId: env.environmentId,
      };
      if (!files.has(filename(scope))) return env;
      // A missing or damaged file must never grant the teardown shortcut.
      const record = await readPreview(scope).catch(() => undefined);
      if (!record) return env;
      const preview: EnvironmentPreview = {
        createdAt: record.createdAt, expiresAt: record.expiresAt, label: record.label,
      };
      return { ...env, preview };
    })),
  })));
}

/** A teardown can only remove services actually created by this fork. */
export async function tearDownPreview(
  scope: Scope, createdAt: string, remove: (inventory: { id: string; kind: string }[]) => Promise<void>,
) {
  const file = fileFor(scope);
  return exclusive(file, async () => {
    const record = await readPreview(scope);
    if (record.createdAt !== createdAt) throw new Error("Preview changed.");
    await remove(record.services);
    // A deleted environment is no longer visible. Do not suggest retrying a completed deletion.
    await unlink(file).catch(() => undefined);
  });
}
