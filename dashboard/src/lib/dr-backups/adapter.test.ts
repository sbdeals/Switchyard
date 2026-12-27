import { createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createReadStream } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backupAdapter } from "./adapter";
import type { BackupSchedule } from "./types";

vi.mock("server-only", () => ({}));
const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, createReadStream: vi.fn(fs.createReadStream) };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    // The test runner's parent directory and namespace root may have arbitrary owners.
    lstat: (part: string) => part.startsWith(process.cwd() + "/") ? fs.lstat(part)
      : { uid: 0, mode: 0o755, isDirectory: () => true },
  };
});

const scope = "3".repeat(64);
const run = randomUUID();
const schedule: BackupSchedule = {
  id: randomUUID(), kind: "postgres", target: "bookings", cron: "15 2 * * *", keep: 1, enabled: true,
  checksum: "SHA-256", encryption: "AES-256-GCM", lastRun: null, nextRun: null, status: "running", retained: 0,
};
const name = `${scope}.${schedule.id}.${run}.syb`;
const key = randomBytes(32);
let work: string;
let dir: string;
let exporter: string;

// Exercise the real filesystem and cipher with a deterministic snapshot stream.
function program(text: string, exitCode: number) {
  spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {
      stdout: Readable.from([Buffer.from(text), Buffer.from(text)]), exitCode, signalCode: null,
    });
    queueMicrotask(() => child.emit("exit", exitCode));
    return child;
  });
}

beforeEach(async () => {
  work = await mkdtemp(join(process.cwd(), ".adapter-test-"));
  dir = join(work, "backups");
  exporter = join(work, "export");
  await mkdir(dir, { mode: 0o700 });
  vi.stubEnv("SWITCHYARD_BACKUP_DIR", dir);
  vi.stubEnv("SWITCHYARD_BACKUP_KEY", key.toString("hex"));
  vi.stubEnv("SWITCHYARD_BACKUP_SOURCES", JSON.stringify([
    { scope, kind: schedule.kind, target: schedule.target, exporter },
  ]));
  await writeFile(exporter, "", { mode: 0o700 });
  spawn.mockReset();
  program("private snapshot".repeat(5000), 0);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(work, { recursive: true, force: true });
});

describe("encrypted backup adapter", () => {
  it("verifies the on-disk checksum, authenticates the file name and encrypts all chunks", async () => {
    const checks = await backupAdapter.create(scope, schedule, run);
    expect(spawn).toHaveBeenCalledExactlyOnceWith(exporter, [], expect.objectContaining({
      shell: false, stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", NODE_ENV: "production" },
    }));
    const path = join(dir, name);
    const bytes = await readFile(path);
    const hash = createHash("sha256").update(bytes).digest("hex");
    expect(checks).toEqual({ sha256: hash, observedSha256: hash });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(bytes.subarray(0, 4).toString()).toBe("SYB1");
    expect(bytes.includes("private snapshot")).toBe(false);
    const decrypt = (identity: string) => {
      const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(4, 16));
      decipher.setAAD(Buffer.from(identity));
      decipher.setAuthTag(bytes.subarray(-16));
      return Buffer.concat([decipher.update(bytes.subarray(16, -16)), decipher.final()]);
    };
    expect(decrypt(name).toString()).toEqual("private snapshot".repeat(10000));
    expect(() => decrypt("other")).toThrow();
    bytes[120] ^= 1;
    expect(() => decrypt(name)).toThrow();
  });

  it("never replaces an existing run, and retention removes only the matching account and schedule", async () => {
    await backupAdapter.create(scope, schedule, run);
    const path = join(dir, name);
    const original = await readFile(path);
    await expect(backupAdapter.create(scope, schedule, run)).rejects.toThrow();
    await backupAdapter.remove("4".repeat(64), schedule, run);
    await backupAdapter.remove(scope, { ...schedule, id: randomUUID() }, run);
    expect((await readFile(path)).equals(original)).toBe(true);
    await backupAdapter.remove(scope, schedule, run);
    await backupAdapter.remove(scope, schedule, run);
    expect(await readdir(dir)).toEqual([]);
  });

  it("discards a corrupted disk copy before it can replace a healthy backup", async () => {
    vi.mocked(createReadStream).mockReturnValueOnce(Readable.from(["corrupted"]) as ReturnType<typeof createReadStream>);
    await expect(backupAdapter.create(scope, schedule, run)).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
  });

  it("keeps backups when a retention retry no longer has a source grant", async () => {
    await backupAdapter.create(scope, schedule, run);
    const original = await readFile(join(dir, name));
    vi.stubEnv("SWITCHYARD_BACKUP_SOURCES", "[]");
    await expect(backupAdapter.remove(scope, schedule, run)).rejects.toThrow("Could not remove the expired backup.");
    expect((await readFile(join(dir, name))).equals(original)).toBe(true);
  });

  it("rejects unassigned targets, other scopes and traversal before exporting", async () => {
    for (const input of [{ kind: "redis" as const }, { target: "other" }, { target: "../bookings" },
      { target: "bookings;ls" }, { id: "../../export" }]) {
      await expect(backupAdapter.create(scope, { ...schedule, ...input }, run)).rejects.toThrow();
    }
    await expect(backupAdapter.create("4".repeat(64), schedule, run)).rejects.toThrow();
    await expect(backupAdapter.remove(scope, schedule, "../export")).rejects.toThrow();
    expect(spawn).not.toHaveBeenCalled();
    expect(await readdir(dir)).toEqual([]);
  });

  it("rejects unsafe permissions, symlinks and missing configuration", async () => {
    await chmod(dir, 0o755);
    await expect(backupAdapter.create(scope, schedule, run)).rejects.toThrow();
    await chmod(dir, 0o700);
    await chmod(exporter, 0o777);
    await expect(backupAdapter.create(scope, schedule, run)).rejects.toThrow();
    await chmod(exporter, 0o700);
    await chmod(work, 0o777);
    await expect(backupAdapter.create(scope, schedule, run)).rejects.toThrow();
    await chmod(work, 0o700);
    const alias = join(work, "alias");
    await symlink(dir, alias);
    vi.stubEnv("SWITCHYARD_BACKUP_DIR", alias);
    await expect(backupAdapter.create(scope, schedule, run)).rejects.toThrow();
    vi.stubEnv("SWITCHYARD_BACKUP_DIR", dir);
    vi.stubEnv("SWITCHYARD_BACKUP_KEY", "");
    await expect(backupAdapter.create(scope, schedule, run)).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
  });

  it.each([["", 0], ["partial", 1]] as const)(
    "discards empty and failed exports without exposing credentials or paths (%#)", async (text, code) => {
      program(text, code);
      await expect(backupAdapter.create(scope, schedule, run))
        .rejects.toThrow(/^Could not save and verify the backup\.$/);
      expect(await readdir(dir)).toEqual([]);
    },
  );
});
