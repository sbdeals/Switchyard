import { createHash, randomUUID } from "node:crypto";
import { readReferenceEnvironment } from "./reference-environment";
import { variableValues } from "./shared-variables";

/** Only value-free tracking diagnostics can cross an action boundary. */
export class PendingChangesError extends Error {}

export type PendingChanges =
  | { count: number; revision: string; unavailable?: false }
  | { unavailable: true; count?: never; revision?: never };
export type ConfigurationHashes = Record<string, string>;
export interface ConfigurationSnapshot { capturedAt: number; fields: ConfigurationHashes }
export interface PendingChangesState {
  version: 2;
  /** Opaque client token: never expose configuration fingerprints to browsers. */
  revision: string;
  baseline: ConfigurationHashes;
  snapshots: ConfigurationSnapshot[];
  /** Successful deployments already considered, including the initial history. */
  successfulStartedAt: number;
}

export const pendingChangeHash = (value: string): string => createHash("sha256").update(value).digest("hex");

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return "{" + Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",") + "}";
  return JSON.stringify(value ?? null);
}

// Display names, descriptions, status, deployment history, and webhook URLs do
// not change the running workload. Keep this allowlist independent of API data.
// The registry password is left out: Dokploy hides it from people who may not
// edit the service, so it would seem to change with the person who looks.
const configurationFields = [
  "sourceType", "buildType", "dockerImage", "dockerfile", "dockerContextPath", "dockerBuildStage",
  "railpackVersion", "herokuVersion", "publishDirectory", "isStaticSpa", "createEnvFile",
  "customGitUrl", "customGitBranch", "customGitBuildPath", "owner", "repository", "branch", "buildPath",
  "githubId", "gitlabId", "bitbucketId", "giteaId", "enableSubmodules",
  "registryUrl", "username", "command", "cpuLimit", "memoryLimit",
  "cpuReservation", "memoryReservation", "replicas", "healthCheckSwarm", "restartPolicySwarm",
  "composeType", "composeFile", "databaseName", "databaseUser", "databasePassword", "databaseRootPassword",
  "externalPort",
] as const;
// Dokploy applies redirects and logins at once, so they are left out as well.
const collectionFields: Record<string, { id: string; fields: string[] }> = {
  domains: { id: "domainId", fields: ["host", "port", "https", "path", "certificateType", "serviceName", "internalPath", "stripPath"] },
  ports: { id: "portId", fields: ["publishedPort", "targetPort", "protocol", "publishMode"] },
  mounts: { id: "mountId", fields: ["type", "mountPath", "volumeName", "hostPath", "filePath", "content", "serviceName"] },
};

/** Avoid recording changes to labels, trigger rules, and other immediate settings. */
export function hasDeploySetting(body: Record<string, unknown>): boolean {
  return Object.keys(body).some((key) => (configurationFields as readonly string[]).includes(key)
    || ["env", "buildArgs", "buildSecrets"].includes(key) || Object.hasOwn(collectionFields, key));
}

/** Persist neither variable names nor values, including inside collection data. */
export function configurationHashes(detail: Record<string, unknown>): ConfigurationHashes {
  const fields: ConfigurationHashes = {};
  const add = (key: string, value: unknown) => { fields[pendingChangeHash(key)] = pendingChangeHash(canonical(value)); };
  for (const key of configurationFields) {
    const value = detail[key];
    if (value !== undefined && value !== null && value !== "" && value !== false) add(`setting:${key}`, value);
  }
  for (const field of ["env", "buildArgs", "buildSecrets"]) {
    const stored = typeof detail[field] === "string" ? detail[field] as string : "";
    const source = field === "env" ? readReferenceEnvironment(stored, "observe") : stored;
    for (const [key, value] of Object.entries(variableValues(source))) add(`${field}:${key}`, value);
  }
  for (const [collection, schema] of Object.entries(collectionFields)) {
    // The domains of a stack are container labels, which only a deployment
    // changes. An application's domains work at once.
    if (collection === "domains" && !detail.composeId) continue;
    const rows = detail[collection];
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      const value = Object.fromEntries(schema.fields.map((key) => [key, row[key] ?? null]));
      const id = typeof row[schema.id] === "string" ? row[schema.id] : canonical(value);
      add(`${collection}:${id}`, value);
    }
  }
  return Object.fromEntries(Object.entries(fields).sort(([a], [b]) => a.localeCompare(b)));
}

function timestamp(value: unknown): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const result = Date.parse(value);
  return Number.isFinite(result) && result >= 0 ? result : null;
}

function successfulDeployments(detail: Record<string, unknown>, now: number): { startedAt: number; cutoff: number }[] {
  if (!Array.isArray(detail.deployments)) return [];
  return detail.deployments.flatMap((deployment) => {
    if (!deployment || typeof deployment !== "object" || deployment.status !== "done") return [];
    // rollbackId identifies an available image snapshot on ordinary deployments,
    // not a rollback execution. Explicit rollback markers/titles are different.
    if (deployment.isRollback === true || deployment.rollback === true
      || /^rollback(?: deployment)?(?: to .+)?$/i.test(String(deployment.title ?? "").trim())
      || /^restore previous deployment$/i.test(String(deployment.description ?? "").trim())) return [];
    const startedAt = timestamp(deployment.startedAt);
    if (startedAt === null || startedAt > now) return [];
    const createdAt = timestamp(deployment.createdAt);
    return [{ startedAt, cutoff: createdAt === null ? startedAt : Math.min(startedAt, createdAt) }];
  }).sort((a, b) => a.startedAt - b.startedAt);
}

export function pendingChangesSummary(state: PendingChangesState, deployments?: unknown): PendingChanges {
  const current = state.snapshots[state.snapshots.length - 1].fields;
  const keys = new Set([...Object.keys(state.baseline), ...Object.keys(current)]);
  const count = [...keys].filter((key) => state.baseline[key] !== current[key]).length;
  // Until a deployment has succeeded, a new service has nothing to compare with.
  // Dokploy keeps only the last ten deployments, so an earlier one counts too.
  const deployed = state.successfulStartedAt > 0 || !Array.isArray(deployments)
    || deployments.some((deployment) => deployment?.status === "done");
  return { count: deployed ? count : 0, revision: state.revision };
}

/**
 * First observation establishes a baseline; older untracked edits cannot be
 * inferred. A completed deploy adopts only a snapshot observed before both
 * queueing and starting, preserving edits made while a build is in flight.
 *
 * A read can span the start of a deployment. Only the time we actually
 * saw the settings is an upper bound on when an external edit happened.
 */
export function observePendingChanges(
  previous: PendingChangesState | null,
  detail: Record<string, unknown>,
  now = Date.now(),
): PendingChangesState {
  const fields = configurationHashes(detail);
  const deployments = successfulDeployments(detail, now);
  if (!previous) return {
    version: 2, revision: randomUUID(), baseline: fields, snapshots: [{ capturedAt: now, fields }],
    successfulStartedAt: deployments.at(-1)?.startedAt ?? 0,
  };
  let baseline = previous.baseline;
  let snapshots = previous.snapshots;
  let successfulStartedAt = previous.successfulStartedAt;
  const last = snapshots[snapshots.length - 1];
  if (canonical(last.fields) !== canonical(fields)) {
    snapshots = [...snapshots, { capturedAt: Math.max(now, last.capturedAt), fields }];
  }
  for (const deployment of deployments) {
    if (deployment.startedAt <= successfulStartedAt) continue;
    successfulStartedAt = deployment.startedAt;
    const candidate = snapshots.findLastIndex((snapshot) => snapshot.capturedAt < deployment.cutoff);
    if (candidate < 0) continue;
    baseline = snapshots[candidate].fields;
    snapshots = snapshots.slice(candidate);
  }
  const changed = canonical(previous.baseline) !== canonical(baseline) || canonical(last.fields) !== canonical(fields);
  return { version: 2, revision: changed ? randomUUID() : previous.revision, baseline, snapshots, successfulStartedAt };
}

/** These mounts are in use already: no deployment has to bring them. */
export function adoptMounts(state: PendingChangesState, mountIds: readonly string[]): PendingChangesState {
  const now = state.snapshots[state.snapshots.length - 1].fields;
  const theirs = mountIds.map((id) => pendingChangeHash(`mounts:${id}`)).filter((key) => now[key]).map((key) => [key, now[key]] as const);
  const adopt = (fields: ConfigurationHashes): ConfigurationHashes =>
    Object.fromEntries([...new Map([...Object.entries(fields), ...theirs])].sort(([a], [b]) => a.localeCompare(b)));
  return {
    ...state, revision: randomUUID(), baseline: adopt(state.baseline),
    snapshots: state.snapshots.map((snapshot) => ({ ...snapshot, fields: adopt(snapshot.fields) })),
  };
}

/** A malformed record must never silently establish a new baseline. */
export function validPendingChangesState(value: unknown): value is PendingChangesState {
  if (!value || typeof value !== "object") return false;
  const state = value as PendingChangesState;
  const hashes = (fields: unknown) => !!fields && typeof fields === "object" && !Array.isArray(fields)
    && Object.entries(fields).every(([key, hash]) => /^[a-f0-9]{64}$/.test(key) && typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash));
  return state.version === 2 && typeof state.revision === "string" && /^[a-f0-9-]{36}$/.test(state.revision) && hashes(state.baseline)
    && Number.isFinite(state.successfulStartedAt) && state.successfulStartedAt >= 0
    && Array.isArray(state.snapshots) && state.snapshots.length > 0
    && state.snapshots.every((snapshot, index) => snapshot && Number.isFinite(snapshot.capturedAt) && snapshot.capturedAt >= 0
      && (index === 0 || snapshot.capturedAt >= state.snapshots[index - 1].capturedAt) && hashes(snapshot.fields))
    && canonical(state.baseline) === canonical(state.snapshots[0].fields);
}
