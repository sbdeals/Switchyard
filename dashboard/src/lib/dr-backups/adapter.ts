import "server-only";
import { spawn } from "node:child_process";
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, lstat, open, realpath, unlink, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { BackupAdapter, BackupSchedule } from "./types";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function trustedPath(path: unknown, directory: boolean) {
  if (typeof path !== "string" || !isAbsolute(path) || await realpath(path) !== path) {
    throw new Error("Invalid backup location.");
  }
  // An untrusted writer on a parent directory could swap a checked file before spawn or unlink.
  for (let part = path; ; part = dirname(part)) {
    const info = await lstat(part);
    const parent = part !== path;
    const owned = info.uid === 0 || info.uid === process.getuid?.();
    const correctType = parent || directory ? info.isDirectory() : info.isFile();
    const forbidden = directory && !parent ? 0o077 : 0o022;
    const stickyParent = parent && (info.mode & 0o1000) !== 0;
    if (!owned || !correctType || (!stickyParent && (info.mode & forbidden) !== 0)) {
      throw new Error("Unsafe backup permissions.");
    }
    if (part === dirname(part)) break;
  }
  return path;
}

async function destination(scope: string, id: string, runId: string) {
  if (typeof scope !== "string" || !/^[a-f0-9]{64}$/.test(scope) ||
      typeof id !== "string" || !uuid.test(id) || typeof runId !== "string" || !uuid.test(runId)) {
    throw new Error("Invalid backup identifier.");
  }
  const dir = await trustedPath(process.env.SWITCHYARD_BACKUP_DIR, true);
  // Never use a user-chosen target in a path. The basename doubles as GCM associated data.
  const name = `${scope}.${id}.${runId}.syb`;
  return { dir, name, path: join(dir, name) };
}

async function exporterFor(scope: string, { kind, target }: BackupSchedule) {
  const sources: unknown = JSON.parse(process.env.SWITCHYARD_BACKUP_SOURCES ?? "[]");
  if (!Array.isArray(sources) || !["postgres", "redis", "volume"].includes(kind) ||
      typeof target !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(target) || target.includes("..")) {
    throw new Error("Invalid backup source.");
  }
  const matches = sources.filter((s) => s?.scope === scope && s.kind === kind && s.target === target);
  if (matches.length !== 1) throw new Error("Backup source unavailable.");
  return trustedPath(matches[0].exporter, false);
}

/** SYB1, 12-byte nonce, ciphertext, 16-byte tag. Plaintext never reaches the filesystem. */
async function exportSnapshot(file: FileHandle, exporter: string, name: string, key: Buffer) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(name));
  const digest = createHash("sha256");
  const write = async (chunk: Buffer) => {
    digest.update(chunk);
    await file.writeFile(chunk);
  };
  await write(Buffer.concat([Buffer.from("SYB1"), nonce]));

  // Only a server-provisioned executable, with no arguments, shell, session or inherited secrets.
  const signal = AbortSignal.timeout(5 * 60_000);
  const child = spawn(exporter, [], {
    cwd: dirname(exporter), env: { PATH: "/usr/local/bin:/usr/bin:/bin", NODE_ENV: "production" },
    shell: false, stdio: ["ignore", "pipe", "ignore"], signal, killSignal: "SIGKILL",
  });
  const success = new Promise<boolean>((resolve) => {
    child.once("error", () => resolve(false));
    child.once("exit", (code) => resolve(code === 0));
  });
  try {
    let bytes = 0;
    await pipeline(child.stdout, async (source) => {
      for await (const chunk of source) {
        bytes += chunk.length;
        if (bytes > 16 * 1024 ** 3) throw new Error("Snapshot exceeds storage limit.");
        await write(cipher.update(chunk));
      }
    }, { signal });
    if (!(await success) || !bytes) throw new Error("Snapshot export failed.");
    await write(Buffer.concat([cipher.final(), cipher.getAuthTag()]));
    await file.sync();
    return digest.digest("hex");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

export const backupAdapter: BackupAdapter = {
  async create(scope, schedule, runId) {
    try {
      const key = process.env.SWITCHYARD_BACKUP_KEY;
      if (!key || !/^[a-f0-9]{64}$/i.test(key)) throw new Error("Invalid backup key.");
      const { dir, name, path } = await destination(scope, schedule.id, runId);
      const exporter = await exporterFor(scope, schedule);
      const temporary = join(dir, `.${randomUUID()}.partial`);
      const file = await open(temporary, "wx", 0o600);
      try {
        const sha256 = await exportSnapshot(file, exporter, name, Buffer.from(key, "hex"))
          .finally(() => file.close());
        const observed = createHash("sha256");
        for await (const chunk of createReadStream(temporary)) observed.update(chunk);
        const observedSha256 = observed.digest("hex");
        if (observedSha256 !== sha256) throw new Error("Backup verification failed.");
        // Publish only complete, verified files. link fails on an existing run ID.
        await link(temporary, path);
        // Durably publish the directory entry before retention can prune the previous backup.
        const directory = await open(dir, "r");
        await directory.sync().finally(() => directory.close());
        return { sha256, observedSha256 };
      } finally {
        await unlink(temporary);
      }
    } catch {
      throw new Error("Could not save and verify the backup.");
    }
  },
  async remove(scope, schedule, runId) {
    try {
      const { path } = await destination(scope, schedule.id, runId);
      // Retention retries can run after a restart, before the next export.
      // Recheck the current source grant before deleting an existing copy.
      const file = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!file) return;
      if (!file.isFile()) throw new Error("Invalid backup file.");
      await exporterFor(scope, schedule);
      await unlink(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    } catch {
      throw new Error("Could not remove the expired backup.");
    }
  },
};
