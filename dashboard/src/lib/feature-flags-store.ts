import "server-only";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { AgentError, forbidden } from "./agent-runtime/errors";
import { type FeatureFlag, validFlagKey } from "./feature-flags";
import { exclusive, metadataDirectory, writeMetadata } from "./metadata-file";

const MAX_FLAGS = 256;
const flagSchema = z.strictObject({
  key: z.string().refine(validFlagKey),
  enabled: z.boolean(),
  percentage: z.number().int().min(0).max(100),
  overrides: z.custom<Record<string, boolean>>(value =>
    !!value && typeof value === "object" && !Array.isArray(value)
    && Object.entries(value).every(([id, rule]) =>
      /^[A-Za-z0-9_-]{1,128}$/.test(id) && id !== "__proto__" && typeof rule === "boolean"),
  ).default({}),
});
const documentSchema = z.array(flagSchema).max(MAX_FLAGS)
  .refine(flags => new Set(flags.map(flag => flag.key)).size === flags.length);

interface FlagScope {
  projectId: string;
  organizationId?: string;
  environments: ReadonlySet<string>;
}
type Change =
  | { action: "create" | "replace"; input: Record<string, unknown> }
  | { action: "toggle"; key: string; enabled: boolean }
  | { action: "delete"; key: string };

async function readFlags(file: string): Promise<FeatureFlag[]> {
  try {
    return documentSchema.parse(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    // Corrupt data must never be overwritten with a new empty document.
    throw error;
  }
}

/** The caller supplies a freshly authorized project and environment grant. */
export async function projectFlags({ projectId, organizationId, environments }: FlagScope, change?: Change) {
  const scope = JSON.stringify([process.env.DOKPLOY_URL, organizationId, projectId]);
  const file = join(metadataDirectory("feature-flags"), createHash("sha256").update(scope).digest("hex") + ".json");
  const flags = change ? await exclusive(file, async () => {
    const saved = await readFlags(file);
    if (change.action === "delete" || change.action === "toggle") {
      if (!validFlagKey(change.key)) throw new AgentError(400, "Invalid flag key.");
      const index = saved.findIndex(flag => flag.key === change.key);
      if (index < 0) throw new AgentError(404, "Flag not found.");
      // A quick toggle must not overwrite rollout changes from another editor.
      if (change.action === "toggle") saved[index].enabled = change.enabled;
      else saved.splice(index, 1);
    } else {
      const parsed = flagSchema.safeParse(change.input);
      if (!parsed.success) throw new AgentError(400, "Check the flag key, enabled state, percentage and overrides.");
      const flag = parsed.data;
      if (Object.keys(flag.overrides).some(id => !environments.has(id))) forbidden();
      const index = saved.findIndex(item => item.key === flag.key);
      if (change.action === "create") {
        if (index >= 0) throw new AgentError(409, "That flag key already exists.");
        if (saved.length >= MAX_FLAGS) throw new AgentError(409, "This project has reached the limit of 256 flags.");
        saved.push(flag);
      } else {
        if (index < 0) throw new AgentError(404, "Flag not found.");
        // Editing the visible overrides must not clear another environment's rule.
        for (const [id, value] of Object.entries(saved[index].overrides)) {
          if (!environments.has(id)) flag.overrides[id] = value;
        }
        saved[index] = flag;
      }
    }
    await writeMetadata(file, saved);
    return saved;
  }) : await readFlags(file);

  return flags.map(flag => ({
    ...flag,
    overrides: Object.fromEntries(Object.entries(flag.overrides).filter(([id]) => environments.has(id))),
  }));
}
