import "server-only";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { openAiSecret, sealAiSecret } from "../ai-secret";
import { exclusive, metadataDirectory } from "../metadata-file";
import { isWireId } from "../wire-bus/validation";
import type { Audit, Device, Job, Task } from "./types";
import { durableWrite, discardCheckpoints, type Checkpoint } from "./checkpoint";
import { denied, DeviceError, invalidCredential, scopeId } from "./validation";

export interface Member {
  device: Device;
  tokenHash: string;
  approvedIp?: string;
  disconnected?: boolean;
  drainUntil?: number;
}

export interface Placement {
  issued?: boolean;
  restored?: boolean;
  serving?: boolean;
  drainRequested?: true;
  requestId?: string;
  startingUntil?: number;
  probe?: true;
  id: string;
  deviceId: string;
  expiresAt: number;
  url?: string;
}

export interface Work {
  job: Job;
  actor: string;
  task?: Task;
  preferredId?: string;
  checkpoint?: Checkpoint;
  revision?: number;
  move?: { from: string; to: string; pooled: boolean; until: number };
  retryAt?: number;
  departing?: string;
  recovering?: boolean;
  lease?: Placement;
  retiring?: Placement;
  failedOn: string[];
  deadline?: number;
  workbench?: boolean;
  probe?: true;
}

export interface Ledger {
  organizationId: string;
  /** Last authenticated project inventory. Detached workers cannot add to it. */
  projectIds: string[];
  verifiedAt?: number;
  retiredProjectIds: string[];
  pendingCleanup?: string[];
  /** Expired scopes are retained solely to detect omissions at the next sync. */
  pausedProjectIds?: string[];
  /** Only codes issued before ID reservation lack a deviceId. */
  invitations: { hash: string; expiresAt: number; deviceId?: string }[];
  members: Member[];
  jobs: Work[];
  audit: Audit[];
}

export function event(state: Ledger, at: number, actor: string, action: string, target: string) {
  state.audit.unshift({ at, actor, action, target });
  state.audit.length = Math.min(state.audit.length, 500);
}

export function newId(): string {
  // The router rejects even UUIDs with long runs of decimal digits.
  let id = randomUUID();
  while (!isWireId(id)) id = randomUUID();
  return id;
}

export function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function matches(value: string, hash: string): boolean {
  return timingSafeEqual(Buffer.from(digest(value)), Buffer.from(hash));
}

// A credential's first ten opaque characters locate one encrypted ledger.
// This is only an index. Verify the full digest under the write lock.
function locator(id: string) {
  return createHash("sha256").update(JSON.stringify([process.env.DOKPLOY_URL ?? "", id]))
    .digest("base64url").slice(0, 10);
}

export function credential(state: Ledger, kind: "pair" | "device") {
  const random = randomBytes(25).toString("base64url").slice(0, kind === "pair" ? 22 : 33);
  return `sy_${kind}_${locator(state.organizationId)}${random}`;
}

type Access = { organizationId: string } | { token: string };
function indexFor(access: Access) {
  if ("organizationId" in access) {
    if (!scopeId.safeParse(access.organizationId).success) throw denied();
    return locator(access.organizationId);
  }
  const match = /^(?:sy_pair_([\w-]{10})[\w-]{22}|sy_device_([\w-]{10})[\w-]{33})$/.exec(access.token);
  if (!match) throw invalidCredential();
  return match[1] || match[2];
}

/**
 * Keep membership, one-use codes, placements and heartbeats in one atomic
 * record. The metadata lock spans Next bundles. A second process sharing the
 * volume must also fail closed (the same rule as the agent session store).
 * Never hold either lock across a model request, worker operation or network IO.
 */
export async function transaction<T>(access: Access, fn: (state: Ledger, now: number) => T | Promise<T>): Promise<T> {
  const index = indexFor(access);
  const directory = metadataDirectory("devices");
  const file = join(/* turbopackIgnore: true */ directory, digest(index) + ".json");
  const context = `devices/v1/${index}`;
  return exclusive(file, async () => {
    if ("organizationId" in access) await mkdir(directory, { recursive: true, mode: 0o700 });
    const handle = await open(file + ".lock", "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" && "token" in access) throw invalidCredential();
      if (error.code === "EEXIST") throw new DeviceError("Device storage is busy. Try again.", 409);
      throw error;
    });
    try {
      await handle.close();
      const raw = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      let previous: string;
      if (raw === undefined) {
        if ("token" in access) throw invalidCredential();
        previous = JSON.stringify({
          organizationId: access.organizationId, projectIds: [], retiredProjectIds: [],
          invitations: [], members: [], jobs: [], audit: [],
        } satisfies Ledger);
      } else {
        previous = openAiSecret(JSON.parse(raw), context);
      }
      const state: Ledger = JSON.parse(previous);
      state.projectIds ??= [];
      state.retiredProjectIds ??= [];
      if (locator(state.organizationId) !== index ||
          ("organizationId" in access && access.organizationId !== state.organizationId)) throw denied();
      // A worker can lose its lease between the sidecar and ledger writes.
      // Track even a first, unpublished checkpoint by its active job ID.
      const portable = state.jobs.filter(w => w.job.portable && w.task).map(w => w.job.id);
      // Retried deletions refer only to jobs already fenced by a durable write.
      if (state.pendingCleanup) {
        const remaining: string[] = [];
        for (const id of state.pendingCleanup) {
          if (state.jobs.some(w => w.job.id === id && (w.task || w.checkpoint))) continue;
          if (!await discardCheckpoints(state.organizationId, id)) remaining.push(id);
        }
        if (remaining.length) state.pendingCleanup = remaining;
        else delete state.pendingCleanup;
      }
      const result = await fn(state, Date.now());
      const removed = portable.filter(id => !state.jobs.some(w => w.job.id === id && (w.task || w.checkpoint)));
      if (removed.length) (state.pendingCleanup ??= []).push(...removed);
      const next = JSON.stringify(state);
      if (next !== previous) {
        await durableWrite(file, sealAiSecret(next, context));
        // Explicit stop or verified retirement only. Never remove the authoritative
        // copy when a device disconnects or a replacement fails its health check.
        for (const id of removed) await discardCheckpoints(state.organizationId, id);
      }
      return result;
    } finally {
      await unlink(file + ".lock");
    }
  });
}
