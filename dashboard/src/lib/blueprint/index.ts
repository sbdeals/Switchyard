export type * from "./types.ts";
export { BlueprintError } from "./schema.ts";
export { planBlueprint } from "./planner.ts";
export { prepareBlueprint } from "./generate.ts";
export { applyBlueprint } from "./apply.ts";

interface Environment { environmentId: string; name: string; isDefault?: boolean | null }

/** A missing or ambiguous selection must never fall through to another project. */
export function defaultEnvironmentId(environments: Environment[], requestedId?: string): string | undefined {
  if (!Array.isArray(environments) || environments.some((e) => typeof e?.environmentId !== "string" || !e.environmentId.trim())) return;
  let matches = environments.filter((e) => requestedId !== undefined ? e.environmentId === requestedId : e.isDefault === true);
  if (requestedId === undefined && !matches.length) {
    matches = environments.length === 1 ? environments : environments.filter((e) => e.name === "production");
  }
  if (matches.length === 1) {
    const id = matches[0]!.environmentId;
    if (environments.filter((e) => e.environmentId === id).length === 1) return id;
  }
}
