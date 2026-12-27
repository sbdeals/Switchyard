import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { openAiSecret, sealAiSecret } from "../ai-secret";
import { metadataDirectory } from "../metadata-file";
import type { Work } from "./ledger";

/** Publish the inactive slot first, then publish its pointer in the ledger.
 * A failure at either rename leaves a complete encrypted generation. */
export async function durableWrite(file: string, sealed: string) {
  const temporary = file + "." + randomUUID() + ".tmp";
  const dir = dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const fd = await open(temporary, "wx", 0o600);
  try {
    try {
      await fd.writeFile(JSON.stringify(sealed));
      await fd.sync();
    } finally {
      await fd.close();
    }
    await rename(temporary, file);
    if (process.platform !== "win32") {
      const parent = await open(dir, "r");
      try { await parent.sync(); }
      finally { await parent.close(); }
    }
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

export type Checkpoint = { slot: 0 | 1; generation: number };
function address(organizationId: string, jobId: string, slot: number) {
  const id = createHash("sha256").update(JSON.stringify([process.env.DOKPLOY_URL, organizationId, jobId])).digest("hex");
  return join(/* turbopackIgnore: true */ metadataDirectory("device-data"), id + "." + slot);
}

function purpose(org: string, work: Work, checkpoint: Checkpoint) {
  return JSON.stringify(["devices/data/v1", org, work.job.projectId, work.job.id, checkpoint.slot, checkpoint.generation]);
}

/** The controller never interprets or extracts a worker's archive. */
export async function readCheckpoint(org: string, work: Work): Promise<string | undefined> {
  if (!work.checkpoint) return;
  const sealed = await readFile(/* turbopackIgnore: true */ address(org, work.job.id, work.checkpoint.slot), "utf8");
  return openAiSecret(JSON.parse(sealed), purpose(org, work, work.checkpoint));
}

export async function saveCheckpoint(org: string, work: Work, archive: string, now: number) {
  const checkpoint: Checkpoint = { slot: work.checkpoint?.slot === 0 ? 1 : 0, generation: (work.revision ?? 0) + 1 };
  await durableWrite(address(org, work.job.id, checkpoint.slot), sealAiSecret(archive, purpose(org, work, checkpoint)));
  work.checkpoint = checkpoint;
  work.job.savedBytes = Buffer.byteLength(archive, "base64");
  work.job.savedAt = now;
}

export async function discardCheckpoints(org: string, jobId: string) {
  const results = await Promise.all([0, 1].map(slot => unlink(address(org, jobId, slot))
    .then(() => true, (error: NodeJS.ErrnoException) => error.code === "ENOENT")));
  return results.every(Boolean);
}
