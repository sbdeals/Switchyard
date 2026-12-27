import { beforeEach, describe, expect, it, vi } from "vitest";
import { contextRedactor } from "../../context-graph/redact";
import type { ServiceContextNode } from "../../context-graph/types";
import {
  listBackupFiles, listDatabaseBackups, requireServiceOwnership, restoreBackup, runDatabaseBackup,
  type BackupFile, type DatabaseBackup,
} from "../../dokploy";
import { backupStamp, backupTools, resolveBackup } from "./backups";
import type { ToolContext } from "./contract";

vi.mock("server-only", () => ({}));
vi.mock("../../dokploy", () => ({
  listBackupFiles: vi.fn(), listDatabaseBackups: vi.fn(), requireServiceOwnership: vi.fn(),
  restoreBackup: vi.fn(), runDatabaseBackup: vi.fn(),
}));

const db: ServiceContextNode = {
  serviceId: "db", environmentId: "prod", name: "Database", appName: "shop-pg", kind: "database", engine: "postgres",
  trust: "data-only", status: "done", health: "running", domains: [], dockerImage: null, sourceType: null,
  deployments: [], envShape: [], pending: { status: "unavailable", count: null },
};
const plan: DatabaseBackup = {
  backupId: "plan", schedule: "0 2 * * *", enabled: true, database: "orders", prefix: "/shop-pg/",
  keepLatestCount: 3, destinationId: "dest", destinationName: "private-bucket",
};
const file: BackupFile = { path: "shop-pg/2026-12-01.sql.gz", name: "2026-12-01.sql.gz", size: 1024, isDir: false };

function context(): ToolContext {
  const services: ServiceContextNode[] = [
    { ...db }, { ...db, serviceId: "cache", engine: "redis" },
    { ...db, serviceId: "app", name: "Store", kind: "application", appName: "shop", engine: undefined },
  ];
  const cursor = { snapshotId: "s", viewId: "v", graphRevision: "g", policyRevision: "p", sequence: 1 };
  const scope = { projectId: "proj", environmentId: "prod" };
  return {
    ...scope, environment: () => "prod", projectName: "Shop", organizationId: "org", actorId: "actor", role: "admin",
    driverId: "codex-cli", sessionId: "chat", callId: "call", fields: {}, requestStatus: vi.fn(),
    signal: new AbortController().signal, redact: contextRedactor(["canary"]),
    snapshot: {
      ...cursor, cursor, scope, services, asOf: "2026-12-05T00:00:00Z", pendingChanges: db.pending, logs: [],
      edges: [{ source: "app", target: "db", kind: "reference" }],
    },
    service: ref => services.find(item => item.serviceId === ref || item.name === ref)!,
  };
}

async function listed(ctx: ToolContext) {
  const result = await backupTools.list_backups({}, ctx);
  const ids = ctx.redact(result.text).match(/bk-[a-f0-9]{24}/g);
  expect(ids).toHaveLength(1);
  return ids![0];
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(listDatabaseBackups).mockResolvedValue([plan]);
  vi.mocked(listBackupFiles).mockResolvedValue([file]);
});

describe("project database backups", () => {
  it.each(["viewer", "editor", "member", "unknown"] as const)("denies %s before all reads and writes", async role => {
    const ctx = { ...context(), role };
    for (const tool of Object.values(backupTools)) {
      await expect(tool({}, ctx)).rejects.toMatchObject({ status: 403 });
    }
    await expect(backupStamp(ctx)).rejects.toMatchObject({ status: 403 });
    expect(requireServiceOwnership).not.toHaveBeenCalled();
  });

  it("rejects a different project, missing organization, or out-of-scope service", async () => {
    const ctx = context();
    await expect(backupTools.list_backups({}, { ...ctx, projectId: "other" })).rejects.toMatchObject({ status: 403 });
    await expect(backupStamp({ ...ctx, organizationId: undefined })).rejects.toMatchObject({ status: 403 });
    ctx.snapshot.services[0].environmentId = "other";
    await expect(backupStamp(ctx)).rejects.toMatchObject({ status: 403 });
    expect(listDatabaseBackups).not.toHaveBeenCalled();
  });

  it("limits bucket results to real, nonempty files inside the configured service folder", async () => {
    const ctx = context();
    vi.mocked(listBackupFiles).mockResolvedValue([
      file, { ...file, isDir: true }, { ...file, size: 0 },
      ...["shop-pg2/other", "other/shop-pg/other", "shop-pg/../other", "shop-pg/%2e%2e/other",
        "shop-pg/other\\file", "shop-pg/other?query"].map(path => ({ ...file, path })),
    ]);
    const result = await backupTools.list_backups({}, ctx);
    expect(result.ok).toBe(true);
    expect(result.text.match(/bk-/g)).toHaveLength(1);
    expect(result.text).toContain(file.name);
    expect(result.text).not.toMatch(/other|private-bucket/);
    expect(requireServiceOwnership).toHaveBeenCalledWith("postgres", "db", ctx.snapshot.scope);
    expect(listDatabaseBackups).toHaveBeenCalledTimes(1);
    expect(listBackupFiles).toHaveBeenCalledWith("dest", "shop-pg/");
  });

  it.each(["/", "/shared/", "/../shop-pg/"])("does not browse unsafe or unbound folder %s", async prefix => {
    vi.mocked(listDatabaseBackups).mockResolvedValue([{ ...plan, prefix }]);
    expect((await backupTools.list_backups({}, context())).ok).toBe(false);
    expect(listBackupFiles).not.toHaveBeenCalled();
  });
});

describe("manual backup requests", () => {
  it("runs only reviewed, enabled database schedules and reports requests rather than completed backups", async () => {
    const ctx = context();
    vi.mocked(listDatabaseBackups).mockResolvedValue([plan, { ...plan, backupId: "paused", enabled: false }]);
    ctx.expectedStamp = await backupStamp(ctx);
    const result = await backupTools.backup_now({}, ctx);
    expect(result.ok).toBe(true);
    expect(result.text).toContain("1 of 1 requests accepted");
    expect(runDatabaseBackup).toHaveBeenCalledExactlyOnceWith("postgres", "plan");
    expect(listBackupFiles).not.toHaveBeenCalled();
  });

  it("blocks missing or stale reviews before any write", async () => {
    const ctx = context();
    await expect(backupTools.backup_now({}, ctx)).rejects.toMatchObject({ status: 409 });
    ctx.expectedStamp = await backupStamp(ctx);
    vi.mocked(listDatabaseBackups).mockResolvedValue([{ ...plan, destinationId: "changed" }]);
    await expect(backupTools.backup_now({}, ctx)).rejects.toMatchObject({ status: 409 });
    vi.mocked(listDatabaseBackups).mockResolvedValue([]);
    await expect(backupStamp(ctx)).rejects.toMatchObject({ status: 409 });
    expect(runDatabaseBackup).not.toHaveBeenCalled();
  });

  it("reports a partial request without leaking provider errors", async () => {
    const ctx = context();
    vi.mocked(listDatabaseBackups).mockResolvedValue([plan, { ...plan, backupId: "second" }]);
    ctx.expectedStamp = await backupStamp(ctx);
    vi.mocked(runDatabaseBackup).mockRejectedValueOnce(new Error("private-bucket/path"));
    const result = await backupTools.backup_now({}, ctx);
    expect(result.ok).toBe(false);
    expect(result.text).toContain("1 of 2 requests accepted");
    expect(result.text).not.toContain("private-bucket");
  });

  it("stops a running batch before a schedule that changed during the first export", async () => {
    const ctx = context();
    const second = { ...plan, backupId: "second" };
    vi.mocked(listDatabaseBackups).mockResolvedValue([plan, second, { ...plan, backupId: "third" }]);
    ctx.expectedStamp = await backupStamp(ctx);
    vi.mocked(runDatabaseBackup).mockImplementationOnce(async () => {
      vi.mocked(listDatabaseBackups).mockResolvedValue([plan, { ...second, enabled: false }]);
    });
    const result = await backupTools.backup_now({}, ctx);
    expect(result.ok).toBe(false);
    expect(result.text).toContain("1 of 3 requests accepted");
    expect(result.text).toContain("configuration changed");
    expect(runDatabaseBackup).toHaveBeenCalledExactlyOnceWith("postgres", "plan");
  });
});

describe("restore a reviewed copy", () => {
  it("pins the only available copy for review and still requires the exact ID at execution", async () => {
    const ctx = context();
    const input = { app: "db" };
    const copy = await resolveBackup(input, ctx);
    expect(copy).toEqual(await listed(ctx));
    expect(await resolveBackup({ ...input, copy }, ctx)).toEqual(copy);
    expect((await backupTools.restore_backup(input, ctx)).ok).toBe(false);
    expect(restoreBackup).not.toHaveBeenCalled();
    vi.mocked(listBackupFiles).mockResolvedValue([{ ...file, path: "shop-pg/replacement.sql" }]);
    expect((await backupTools.restore_backup({ ...input, copy }, ctx)).ok).toBe(false);
    expect(restoreBackup).not.toHaveBeenCalled();
  });

  it("never picks a latest-looking file, and honors a reviewed ID after a second backup appears", async () => {
    const ctx = context();
    const copy = await resolveBackup({ app: "db" }, ctx);
    vi.mocked(listBackupFiles).mockResolvedValue([{ ...file, path: "shop-pg/2026-12-05.sql.gz" }, file]);
    await expect(resolveBackup({ app: "db" }, ctx)).rejects.toThrow("explicit copy ID");
    await expect(resolveBackup({ app: "db", copy }, ctx)).resolves.toEqual(copy);
    expect(restoreBackup).not.toHaveBeenCalled();
    await backupTools.restore_backup({ app: "db", copy }, ctx);
    expect(restoreBackup).toHaveBeenCalledWith(expect.objectContaining({ backupFile: file.path }));
  });

  it("requires explicit selection for other schedules or an incomplete listing", async () => {
    const ctx = context();
    const other = { ...plan, backupId: "other", destinationId: "second", enabled: false };
    vi.mocked(listDatabaseBackups).mockResolvedValueOnce([plan, other]);
    await expect(resolveBackup({ app: "db" }, ctx)).rejects.toThrow("explicit copy ID");
    vi.mocked(listDatabaseBackups).mockResolvedValueOnce([plan, { ...other, prefix: "/shared/" }]);
    await expect(resolveBackup({ app: "db" }, ctx)).rejects.toThrow("explicit copy ID");
    vi.mocked(listBackupFiles).mockResolvedValueOnce([file, { ...file, size: 0 }]);
    await expect(resolveBackup({ app: "db" }, ctx)).rejects.toThrow("explicit copy ID");
    vi.mocked(listBackupFiles).mockRejectedValueOnce(new Error("private-provider-error"));
    await expect(resolveBackup({ app: "db" }, ctx)).rejects.toThrow("Could not inspect");
    expect(restoreBackup).not.toHaveBeenCalled();
  });

  it("does not convert an empty, malformed or stale selection into a default", async () => {
    const ctx = context();
    for (const copy of ["", null, file.path, "bk-" + "0".repeat(24)]) {
      await expect(resolveBackup({ app: "db", copy }, ctx)).rejects.toMatchObject({ status: 409 });
    }
    vi.mocked(listBackupFiles).mockResolvedValueOnce([]);
    await expect(resolveBackup({ app: "db" }, ctx)).rejects.toMatchObject({ status: 409 });
    await expect(resolveBackup({ app: "db", with_database: false }, ctx)).rejects.toMatchObject({ status: 409 });
    await expect(resolveBackup({ app: "db" }, { ...ctx, role: "viewer" })).rejects.toMatchObject({ status: 403 });
    expect(restoreBackup).not.toHaveBeenCalled();
  });

  it.each(["db", "Store"])("resolves %s to one database and freshly lists its copy before restore", async app => {
    const ctx = context();
    ctx.role = "owner";
    const copy = await listed(ctx);
    const result = await backupTools.restore_backup({ app, copy, with_database: true }, ctx);
    expect(result.ok).not.toBe(false);
    expect(listBackupFiles).toHaveBeenCalledTimes(2);
    expect(restoreBackup).toHaveBeenCalledExactlyOnceWith({
      engine: "postgres", databaseId: "db", databaseName: "orders", backupFile: file.path, destinationId: "dest",
    });
  });

  it("rejects missing IDs, paths, excluded databases, inferred or ambiguous dependencies and whole-host restores", async () => {
    const ctx = context();
    const copy = await listed(ctx);
    for (const input of [{ app: "db" }, { app: "db", copy: file.path }, { app: "cache", copy },
      { app: "app", copy, with_database: false }]) {
      expect((await backupTools.restore_backup(input, ctx)).ok).toBe(false);
    }
    ctx.snapshot.edges[0].kind = "inferred";
    expect((await backupTools.restore_backup({ app: "app", copy }, ctx)).ok).toBe(false);
    ctx.snapshot.edges[0].kind = "dependency";
    ctx.snapshot.edges.push({ source: "app", target: "cache", kind: "reference" });
    expect((await backupTools.restore_backup({ app: "app", copy }, ctx)).ok).toBe(false);
    await expect(backupTools.restore_backup({ app: "everything", copy }, ctx)).rejects.toMatchObject({ status: 400 });
    expect(restoreBackup).not.toHaveBeenCalled();
  });

  it("checks identity, object metadata, duplicates, and revocation on every restore", async () => {
    const ctx = context();
    const input = { app: "db", copy: await listed(ctx) };
    vi.mocked(listDatabaseBackups).mockResolvedValueOnce([{ ...plan, database: "different" }]);
    expect((await backupTools.restore_backup(input, ctx)).ok).toBe(false);
    for (const files of [[], [file, file], [{ ...file, size: 2048 }], [{ ...file, path: "shop-pg/other.sql" }]]) {
      vi.mocked(listBackupFiles).mockResolvedValueOnce(files);
      expect((await backupTools.restore_backup(input, ctx)).ok).toBe(false);
    }
    vi.mocked(requireServiceOwnership).mockRejectedValueOnce(Object.assign(new Error("revoked"), { status: 403 }));
    await expect(backupTools.restore_backup(input, ctx)).rejects.toMatchObject({ status: 403 });
    expect(restoreBackup).not.toHaveBeenCalled();
  });

  it("stops on cancellation during a storage read", async () => {
    const ctx = context();
    const input = { app: "db", copy: await listed(ctx) };
    const controller = new AbortController();
    ctx.signal = controller.signal;
    vi.mocked(listBackupFiles).mockImplementationOnce(async () => {
      controller.abort();
      return [file];
    });
    await expect(backupTools.restore_backup(input, ctx)).rejects.toMatchObject({ name: "AbortError" });
    expect(restoreBackup).not.toHaveBeenCalled();
  });

  it("checks the destination again if the schedule changes during the file listing", async () => {
    const ctx = context();
    const input = { app: "db", copy: await listed(ctx) };
    vi.mocked(listBackupFiles).mockImplementationOnce(async () => {
      vi.mocked(listDatabaseBackups).mockResolvedValue([{ ...plan, destinationId: "changed" }]);
      return [file];
    });
    await expect(backupTools.restore_backup(input, ctx)).rejects.toMatchObject({ status: 409 });
    expect(restoreBackup).not.toHaveBeenCalled();
  });

  it("reports a failed restore without reflecting provider logs", async () => {
    const ctx = context();
    const input = { app: "db", copy: await listed(ctx) };
    vi.mocked(restoreBackup).mockRejectedValueOnce(new Error("private-storage-url"));
    const result = await backupTools.restore_backup(input, ctx);
    expect(result.ok).toBe(false);
    expect(result.text).not.toContain("private-storage-url");
  });
});
