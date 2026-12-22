import "server-only";
import { unstable_rethrow } from "next/navigation";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  observePendingChanges, pendingChangeHash, pendingChangesSummary, validPendingChangesState,
  type PendingChanges, type PendingChangesState,
} from "./pending-changes";

const runtime = globalThis as unknown as {
  __switchyardPendingChangeLocks?: Map<string, Promise<void>>;
  __switchyardPendingChangeReads?: Map<string, number>;
  __switchyardOtherChangeAt?: number;
};
const locks = runtime.__switchyardPendingChangeLocks ??= new Map<string, Promise<void>>();
/** When the settings were last read. Any other change happened after that. */
const reads = runtime.__switchyardPendingChangeReads ??= new Map<string, number>();
let writeFailed = false;

function metadataPath(type: string, id: string): string {
  const directory = process.env.SWITCHYARD_PENDING_CHANGES_DIR?.trim()
    || path.join(process.env.SWITCHYARD_AGENT_KEY_FILE?.trim()
      ? path.dirname(process.env.SWITCHYARD_AGENT_KEY_FILE.trim()) : path.join(process.cwd(), "data"), "pending-changes");
  const identity = pendingChangeHash(JSON.stringify([process.env.DOKPLOY_URL ?? "", type, id]));
  return path.join(directory, `pending-${identity}.json`);
}

async function exclusive<T>(file: string, operation: () => Promise<T>): Promise<T> {
  const previous = locks.get(file) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  locks.set(file, current);
  await previous;
  try { return await operation(); }
  finally {
    release();
    if (locks.get(file) === current) locks.delete(file);
  }
}

/** An unreadable file counts as no record yet: tracking starts again. */
async function load(file: string): Promise<PendingChangesState | null> {
  try {
    const value: unknown = JSON.parse(await readFile(file, "utf8"));
    return validPendingChangesState(value) ? value : null;
  } catch {
    return null;
  }
}

/** The count is only a hint: a full disk must not stop the dashboard or a save. */
async function persist(file: string, state: PendingChangesState): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(temporary, JSON.stringify(state), { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(temporary, file);
    writeFailed = false;
  } catch (error) {
    // The dashboard reads every few seconds; log a lasting problem only once.
    if (!writeFailed) console.warn("[pending changes] could not save a record:", (error as NodeJS.ErrnoException).code);
    writeFailed = true;
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

/**
 * Remembers when a port, volume or domain was changed here. Dokploy's calls for
 * them don't name the service, so the time counts for every service.
 */
export async function withChangeTime<T>(mutate: () => Promise<T>): Promise<T> {
  runtime.__switchyardOtherChangeAt = Date.now();
  try { return await mutate(); }
  finally { runtime.__switchyardOtherChangeAt = Date.now(); }
}

async function observe(file: string, detail: Record<string, unknown>, observedAt?: number): Promise<PendingChanges> {
  const previous = await load(file);
  // Workspace detail can have been fetched before a mutation obtained this
  // lock. Do not let that older response append a false configuration revert.
  if (previous && observedAt !== undefined && observedAt <= previous.snapshots.at(-1)!.capturedAt) {
    return pendingChangesSummary(previous, detail.deployments);
  }
  const now = Date.now();
  const lastRead = Math.max(reads.get(file) ?? 0, runtime.__switchyardOtherChangeAt ?? 0);
  const next = observePendingChanges(previous, detail, now, lastRead, observedAt);
  reads.set(file, observedAt ?? now);
  if (JSON.stringify(previous) !== JSON.stringify(next)) await persist(file, next);
  return pendingChangesSummary(next, detail.deployments);
}

/** Detail must already have been fetched through the caller's authorized session. */
export async function readPendingChanges(
  type: string, id: string, detail: Record<string, unknown>, observedAt?: number,
): Promise<PendingChanges> {
  const file = metadataPath(type, id);
  return exclusive(file, () => observe(file, detail, observedAt));
}

/** Authorization belongs to readDetail/mutate; no credentials are retained here. */
export async function withPendingChangeTracking<T>(
  type: string,
  id: string,
  readDetail: () => Promise<Record<string, unknown>>,
  mutate: () => Promise<T>,
): Promise<T> {
  const file = metadataPath(type, id);
  const readSettings = async () => {
    try { return await readDetail(); }
    catch (error) {
      unstable_rethrow(error);
      throw new Error("Could not read deployment settings. Check your session and service access.");
    }
  };
  return exclusive(file, async () => {
    // The configuration before the first change is the baseline to compare with.
    await observe(file, await readSettings());
    const result = await mutate();
    // A deployment that started before this moment may not include the change.
    reads.set(file, Date.now());
    // The change is stored now, so a failed read must not report it as failed.
    // The next workspace read records it.
    await readDetail().then((detail) => observe(file, detail)).catch(unstable_rethrow);
    return result;
  });
}
