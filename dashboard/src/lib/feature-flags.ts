/** Shared by the browser preview and the authenticated evaluation API. */
export interface FeatureFlag {
  key: string;
  enabled: boolean;
  percentage: number;
  overrides: Record<string, boolean>;
}

export interface FlagContext {
  projectId: string;
  environmentId?: string;
  subject?: string;
}

export function validFlagKey(key: string): boolean {
  return /^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(key) && key !== "constructor" && key !== "prototype";
}

/** FNV-1a with a final mix so consecutive numeric IDs spread over the range.
 * Never seed with the rollout percentage. Increasing it keeps existing users.
 * This is deterministic sampling, never an authorization decision. */
function bucket(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash = Math.imul(hash ^ seed.charCodeAt(i), 16777619);
  }
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  return ((hash ^ (hash >>> 16)) >>> 0) / 0x100000000;
}

export function evaluateFeatureFlag(flag: FeatureFlag, { projectId, environmentId, subject = "anonymous" }: FlagContext): boolean {
  // A global kill switch always wins, including over an explicit environment opt-in.
  if (!flag.enabled) return false;
  if (environmentId && Object.hasOwn(flag.overrides, environmentId)) return flag.overrides[environmentId] === true;
  return bucket(JSON.stringify([projectId, flag.key, subject])) < flag.percentage / 100;
}

export function evaluateFeatureFlags(flags: readonly FeatureFlag[], context: FlagContext) {
  const values = Object.fromEntries(flags.map(flag => [flag.key, evaluateFeatureFlag(flag, context)]));
  return { values, SWITCHYARD_FLAGS: JSON.stringify(values) };
}
