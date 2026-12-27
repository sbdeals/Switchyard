import "server-only";
import { createHash } from "node:crypto";
import { CONTEXT_ID } from "../../context-graph/project";
import type { ServiceContextNode } from "../../context-graph/types";
import {
  listBackupFiles, listDatabaseBackups, requireServiceOwnership, restoreBackup, runDatabaseBackup,
  type BackupEngine, type BackupFile, type DatabaseBackup,
} from "../../dokploy";
import { canAdministerWorkspace } from "../../workspace-access";
import { AgentError, conflict, forbidden } from "../errors";
import type { ToolContext, ToolHandlers, ToolInput } from "./contract";

// The account-level recovery scheduler has no project binding, and its restore
// check is a dry run. Use the same per-database operations as the Backups tab.
type Database = ServiceContextNode & { kind: "database"; engine: BackupEngine };
const coverage = "Only configured database backups in this scope. App files, settings, Redis and separate recovery exports are excluded.";
const failed = (text: string) => ({ ok: false, text });
const hash = (key: unknown) => createHash("sha256").update(JSON.stringify(key)).digest("hex");

function supported(node: ServiceContextNode): node is Database {
  return node.kind === "database" && !!node.engine && ["postgres", "mysql", "mariadb", "mongo"].includes(node.engine);
}

function authorize(ctx: ToolContext) {
  ctx.signal.throwIfAborted();
  const { scope, services } = ctx.snapshot;
  if (!canAdministerWorkspace(ctx.role) || !ctx.actorId || !ctx.organizationId ||
      scope.projectId !== ctx.projectId || scope.environmentId !== ctx.environmentId ||
      services.some(node => ctx.environmentId && ctx.environmentId !== node.environmentId)) forbidden();
}

async function checkOwner(ctx: ToolContext, db: Database) {
  ctx.signal.throwIfAborted();
  await requireServiceOwnership(db.engine, db.serviceId, { projectId: ctx.projectId, environmentId: db.environmentId });
  ctx.signal.throwIfAborted();
}

async function schedules(ctx: ToolContext, db: Database) {
  await checkOwner(ctx, db);
  const plans = await listDatabaseBackups(db.engine, db.serviceId);
  ctx.signal.throwIfAborted();
  if (new Set(plans.map(p => p.backupId)).size !== plans.length ||
      plans.some(p => typeof p.backupId !== "string" || !CONTEXT_ID.test(p.backupId) ||
        typeof p.destinationId !== "string" || !CONTEXT_ID.test(p.destinationId) ||
        typeof p.database !== "string" || !/^\w[\w.-]{0,127}$/.test(p.database) ||
        typeof p.prefix !== "string" || typeof p.schedule !== "string" || typeof p.enabled !== "boolean")) {
    throw new AgentError(409, "Check the database backup configuration.");
  }
  return plans;
}

// Destinations are shared across the organization. Search only within an
// app-specific folder and check the exact boundary again on every result.
function folder(db: Database, plan: DatabaseBackup) {
  const path = plan.prefix.replace(/^\/|\/$/g, "");
  const parts = path.split("/");
  if (!db.appName || !parts.includes(db.appName) ||
      !parts.every(part => /^[\w-][\w.-]*$/.test(part))) return;
  return path + "/";
}

function target(ctx: ToolContext, db: Database, plan: DatabaseBackup) {
  return [ctx.organizationId, ctx.projectId, db.environmentId, db.engine, db.serviceId, db.appName,
    plan.backupId, plan.database, plan.destinationId, plan.prefix];
}

async function copies(ctx: ToolContext, db: Database, plan: DatabaseBackup, prefix: string) {
  ctx.signal.throwIfAborted();
  const files = await listBackupFiles(plan.destinationId, prefix);
  ctx.signal.throwIfAborted();
  let complete = true;
  const items = files.flatMap(file => {
    if (file.isDir === true) return [];
    if (typeof file.path !== "string") {
      complete = false;
      return [];
    }
    const path = file.path.replace(/^\//, "");
    if (!path.startsWith(prefix)) return [];
    const parts = path.split("/");
    if (file.isDir !== false || !Number.isSafeInteger(file.size) || file.size <= 0 || file.path.length > 1024 ||
        !parts.every(part => /^[\w-][\w.-]*$/.test(part))) {
      complete = false;
      return [];
    }
    // An ID is a selector, never authorization or a file integrity claim.
    const id = "bk-" + hash([target(ctx, db, plan), file.path, file.size]).slice(0, 24);
    return [{ id, file, name: parts.at(-1)! }];
  });
  return { items, complete };
}

function checkFailure(ctx: ToolContext, error: unknown) {
  ctx.signal.throwIfAborted();
  if (error instanceof AgentError) throw error;
  if (error && typeof error === "object" && "status" in error &&
      (error.status === 401 || error.status === 403)) forbidden();
  // Never send provider errors, object paths or destination details to a model.
}

async function list(ctx: ToolContext) {
  authorize(ctx);
  const lines = [coverage];
  let complete = true;
  for (const db of ctx.snapshot.services.filter(supported)) {
    const label = ctx.redact(`${db.name} (${db.serviceId})`);
    try {
      const plans = await schedules(ctx, db);
      if (!plans.length) lines.push(`${label} has no backup schedule.`);
      for (const plan of plans) {
        lines.push(ctx.redact(`${label} / ${plan.database} · ${plan.enabled ? "enabled" : "paused"} · ${plan.schedule}`));
        const prefix = folder(db, plan);
        if (!prefix) {
          lines.push("The storage folder does not identify this database. Review files in the Backups tab.");
          complete = false;
          continue;
        }
        const { items } = await copies(ctx, db, plan, prefix);
        if (!items.length) lines.push("No matching files.");
        for (const { id, file, name } of items.sort((a, b) => b.name.localeCompare(a.name)).slice(0, 10)) {
          lines.push(`- ${id} · ${ctx.redact(name.slice(0, 120))} · ${file.size} bytes`);
        }
        if (items.length > 10) lines.push(`${items.length - 10} more files in the Backups tab.`);
      }
    } catch (error) {
      checkFailure(ctx, error);
      complete = false;
      lines.push(`${label} · could not check all backups.`);
    }
  }
  if (lines.length === 1) lines.push("No supported databases here.");
  lines.push("The storage listing does not verify recovery or provide backup times. Select a copy ID when several files exist.");
  return { ok: complete, text: lines.join("\n") };
}

function jobKey(ctx: ToolContext, db: Database, plan: DatabaseBackup) {
  return hash([target(ctx, db, plan), plan.enabled, plan.schedule, plan.keepLatestCount]);
}

async function prepare(ctx: ToolContext) {
  authorize(ctx);
  const jobs: { db: Database; plan: DatabaseBackup }[] = [];
  try {
    for (const db of ctx.snapshot.services.filter(supported)) {
      for (const plan of await schedules(ctx, db)) {
        if (plan.enabled) jobs.push({ db, plan });
      }
    }
  } catch (error) {
    checkFailure(ctx, error);
    throw new AgentError(409, "Could not check all backup schedules. No backups started.");
  }
  if (!jobs.length) throw new AgentError(409, "No enabled database backup schedules here. Check the Backups tab.");
  if (new Set(jobs.map(job => job.plan.backupId)).size !== jobs.length) conflict();
  jobs.sort((a, b) => a.plan.backupId.localeCompare(b.plan.backupId));
  const stamp = hash(jobs.map(({ db, plan }) => jobKey(ctx, db, plan)));
  return { jobs, stamp };
}

export async function backupStamp(ctx: ToolContext): Promise<string> {
  return (await prepare(ctx)).stamp;
}

async function run(ctx: ToolContext) {
  const { jobs, stamp } = await prepare(ctx);
  if (stamp !== ctx.expectedStamp) conflict();
  const lines = [coverage, "Only enabled schedules were selected."];
  let accepted = 0;
  for (const { db, plan } of jobs) {
    const label = ctx.redact(`${db.name} (${db.serviceId}) / ${plan.database}`);
    try {
      // A previous export can take minutes. Recheck each exact schedule
      // after the batch review and before sending its individual request.
      const current = await schedules(ctx, db);
      if (!current.some(item => jobKey(ctx, db, item) === jobKey(ctx, db, plan))) {
        lines.push(`${label} · configuration changed. Stopped before sending this and all remaining requests.`);
        break;
      }
      await runDatabaseBackup(db.engine, plan.backupId);
      accepted++;
      lines.push(`${label} · backup requested.`);
    } catch (error) {
      checkFailure(ctx, error);
      lines.push(`${label} · request unconfirmed.`);
    }
  }
  lines.push(`${accepted} of ${jobs.length} requests accepted. Check list_backups for new files before relying on them.`);
  return { ok: accepted === jobs.length, text: lines.join("\n") };
}

function restoreTarget(ctx: ToolContext, app: unknown) {
  if (typeof app !== "string" || !app.trim() || /^(all|everything|all apps)$/i.test(app.trim())) {
    throw new AgentError(400, "Choose one database or app.");
  }
  const service = ctx.service(app);
  const { services, edges } = ctx.snapshot;
  const node = services.find(item => item.serviceId === service.serviceId);
  if (!node) forbidden();
  if (node.kind === "database") return node;
  // A guessed link must never select the target of an overwrite.
  const linked = services.filter(item => item.kind === "database" && item.environmentId === node.environmentId &&
    edges.some(edge => edge.source === node.serviceId && edge.target === item.serviceId &&
      (edge.kind === "reference" || edge.kind === "dependency")));
  if (linked.length === 1) return linked[0];
}

type Selection = { db: Database; plan: DatabaseBackup; file: BackupFile; id: string };

async function selectCopy(
  input: ToolInput, ctx: ToolContext, reviewing: boolean,
): Promise<Selection | ReturnType<typeof failed>> {
  authorize(ctx);
  if (input.with_database === false) return failed("Only database data can be restored here. No files or settings were changed.");
  const db = restoreTarget(ctx, input.app);
  if (!db || !supported(db)) return failed("Choose one existing PostgreSQL, MySQL, MariaDB or MongoDB database from list_backups.");
  const automatic = reviewing && input.copy === undefined;
  if (!automatic && (typeof input.copy !== "string" || !/^bk-[a-f0-9]{24}$/.test(input.copy))) {
    return failed("Choose a specific copy ID from list_backups before overwriting the database.");
  }
  // Dokploy provides no authoritative creation time or recovery test. Never
  // infer chronology from a filename, an S3 path or the order of a listing.
  let selected: Selection | undefined;
  const ambiguous = "Cannot identify a single copy. Choose an explicit copy ID from list_backups.";
  for (const plan of await schedules(ctx, db)) {
    const prefix = folder(db, plan);
    if (!prefix) {
      if (automatic) return failed(ambiguous);
      continue;
    }
    const { items, complete } = await copies(ctx, db, plan, prefix);
    if (automatic && !complete) return failed(ambiguous);
    for (const { id, file } of items) {
      if (!automatic && id !== input.copy) continue;
      if (selected) return failed(ambiguous);
      selected = { db, plan, file, id };
    }
  }
  return selected ?? failed("This copy is missing or changed. Check list_backups again.");
}

/** Resolve before the preview is signed. Execution always needs the exact
 * reviewed ID, even if a single, different file has appeared by then. */
export async function resolveBackup(input: ToolInput, ctx: ToolContext): Promise<string> {
  try {
    const selected = await selectCopy(input, ctx, true);
    if ("text" in selected) throw new AgentError(409, selected.text);
    return selected.id;
  } catch (error) {
    checkFailure(ctx, error);
    throw new AgentError(409, "Could not inspect the available backups. No restore started.");
  }
}

async function restore(input: ToolInput, ctx: ToolContext) {
  try {
    const selected = await selectCopy(input, ctx, false);
    if ("text" in selected) return selected;
    const { db, plan, file, id } = selected;
    const current = await schedules(ctx, db);
    if (!current.some(item => jobKey(ctx, db, item) === jobKey(ctx, db, plan))) conflict();
    await restoreBackup({
      engine: db.engine, databaseId: db.serviceId, databaseName: plan.database,
      backupFile: file.path, destinationId: plan.destinationId,
    });
    return { text: ctx.redact(`Dokploy finished the restore request for ${id} into ${db.name} / ${plan.database}. Verify the database before resuming writes. App files and settings were unchanged.`) };
  } catch (error) {
    checkFailure(ctx, error);
    return failed("Restore unconfirmed. Check the database and backup logs before retrying.");
  }
}

export const backupTools: ToolHandlers = {
  list_backups: (_, ctx) => list(ctx),
  backup_now: (_, ctx) => run(ctx),
  restore_backup: restore,
};
