import "server-only";
import { unstable_rethrow } from "next/navigation";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  observePendingChanges, pendingChangeHash, PendingChangesError, pendingChangesSummary, validPendingChangesState,
  type PendingChanges, type PendingChangesState,
} from "./pending-changes";

const STORAGE_ERROR = "Could not record deployment changes. Check dashboard data storage and try again.";
const runtime = globalThis as unknown as { __switchyardPendingChangeLocks?: Map<string, Promise<void>> };
const locks = runtime.__switchyardPendingChangeLocks ??= new Map<string, Promise<void>>();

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

async function load(file: string): Promise<PendingChangesState | null> {
  try {
    const value: unknown = JSON.parse(await readFile(file, "utf8"));
    if (!validPendingChangesState(value)) throw new Error();
    return value;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
    // Parser diagnostics can quote the record. Filesystem errors include paths.
    throw new PendingChangesError(STORAGE_ERROR);
  }
}

async function persist(file: string, state: PendingChangesState): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(temporary, JSON.stringify(state), { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } catch {
    throw new PendingChangesError(STORAGE_ERROR);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

/** Detail must already have been fetched through the caller's authorized session. */
export async function readPendingChanges(
  type: string, id: string, detail: Record<string, unknown>, observedAt?: number,
): Promise<PendingChanges> {
  const file = metadataPath(type, id);
  return exclusive(file, async () => {
    const previous = await load(file);
    // A workspace response requested before the last mutation can arrive
    // after it. It cannot establish a new snapshot or prove a deployment.
    if (previous && observedAt !== undefined && observedAt <= previous.snapshots.at(-1)!.capturedAt) {
      return pendingChangesSummary(previous, detail.deployments);
    }
    const next = observePendingChanges(previous, detail);
    if (JSON.stringify(previous) !== JSON.stringify(next)) await persist(file, next);
    return pendingChangesSummary(next, detail.deployments);
  });
}

/** Authorization belongs to readDetail/mutate; no credentials are retained here. */
export async function withPendingChangeTracking<T>(
  type: string,
  id: string,
  readDetail: () => Promise<Record<string, unknown>>,
  mutate: () => Promise<T>,
): Promise<T> {
  const file = metadataPath(type, id);
  return exclusive(file, async () => {
    const previous = await load(file);
    let detail;
    try { detail = await readDetail(); }
    catch (error) {
      unstable_rethrow(error);
      throw new PendingChangesError("Could not read deployment settings. Check your session and service access.");
    }
    // Check writability even if the baseline hasn't changed since the last poll.
    const before = observePendingChanges(previous, detail);
    await persist(file, before);
    const result = await mutate();
    try {
      const after = observePendingChanges(before, await readDetail());
      if (JSON.stringify(before) !== JSON.stringify(after)) await persist(file, after);
    } catch (error) {
      unstable_rethrow(error);
      throw new PendingChangesError("Settings were saved, but pending changes could not be verified. Refresh the dashboard before retrying.");
    }
    return result;
  });
}
