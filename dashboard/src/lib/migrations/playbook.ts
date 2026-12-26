import { extensions, methods, poolers, sampleProfile, targets } from "./playbook-types";
import type { Extension, Playbook, PlaybookProfile, PreflightCheck } from "./playbook-types";
import { applicationSteps, databaseSteps } from "./playbook-steps";

export * from "./playbook-types";

function invalid(): never {
  throw new Error("Invalid cutover profile. Use the sample fields, supported choices and whole numbers in range.");
}

function choice<T extends string>(value: unknown, choices: readonly T[]): T {
  return choices.find(option => option === value) ?? invalid();
}

function count(value: unknown, min: number, max: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max
    ? value : invalid();
}

function flag(value: unknown): boolean {
  return typeof value === "boolean" ? value : invalid();
}

function extensionList(value: unknown): Extension[] {
  if (!Array.isArray(value) || value.length > extensions.length) invalid();
  const names = Array.from(value, name => choice(name, extensions));
  if (new Set(names).size !== names.length) invalid();
  return names;
}

// No free-form names, connection strings, commands or partial profiles. Never
// fill missing attestations from the successful sample during validation.
const fields = Object.keys(sampleProfile);
function parseProfile(input: unknown): PlaybookProfile {
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid();
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== null && prototype !== Object.prototype) invalid();
  if (Object.keys(input).length !== fields.length || !fields.every(key => Object.hasOwn(input, key))) invalid();
  const p = input as Record<string, unknown>;
  return {
    target: choice(p.target, targets),
    method: choice(p.method, methods),
    sizeGiB: count(p.sizeGiB, 1, 1048576),
    throughputMiBps: count(p.throughputMiBps, 1, 65536),
    maxFreezeMinutes: count(p.maxFreezeMinutes, 1, 10080),
    sourceMajor: count(p.sourceMajor, 14, 99),
    targetMajor: count(p.targetMajor, 14, 99),
    extensions: extensionList(p.extensions),
    availableExtensions: extensionList(p.availableExtensions),
    logicalEnabled: flag(p.logicalEnabled),
    replicaIdentityReady: flag(p.replicaIdentityReady),
    schemaReady: flag(p.schemaReady),
    rolesReady: flag(p.rolesReady),
    rlsReady: flag(p.rlsReady),
    bucketsReady: flag(p.bucketsReady),
    pooler: choice(p.pooler, poolers),
    poolerTested: flag(p.poolerTested),
  };
}

function selectMethod(p: PlaybookProfile): Playbook["method"] {
  if (p.target === "app") return "blue-green";
  if (p.method !== "auto") return p.method;
  return p.logicalEnabled && p.replicaIdentityReady ? "logical" : "dump";
}

function estimateWindow(p: PlaybookProfile, method: Playbook["method"]): Playbook["estimate"] {
  if (method === "blue-green") {
    return {
      transferMinutes: 0,
      freezeMinutes: 3,
      assumptions: "Allow two minutes to drain workers and one to switch routes. Reads stay live. Rehearse with real connection lifetimes.",
    };
  }
  const transferMinutes = Math.ceil(p.sizeGiB * 1024 / p.throughputMiBps / 60);
  const passes = method === "dump" ? 3 : 1;
  return {
    transferMinutes,
    freezeMinutes: Math.ceil(1.25 * (5 + passes * transferMinutes)),
    assumptions: [
      "Budget five minutes to drain, switch and smoke test, plus 25% margin.",
      method === "dump"
        ? "Include three passes during the write freeze for dump, restore and verification."
        : "Initial copy runs online. Allow one verification pass during the write freeze after replication catches up.",
      "Use the slowest rehearsed throughput including index builds, hash sorting and bucket deltas. Scan both sides concurrently. Rehearsal times override this estimate.",
    ].join(" "),
  };
}

function check(name: string, passed: boolean, guidance: string, sql?: string): PreflightCheck {
  return { name, status: passed ? "pass" : "blocker", guidance, ...(sql ? { sql } : {}) };
}

function databaseChecks(p: PlaybookProfile, method: Playbook["method"]): PreflightCheck[] {
  const supabase = p.target === "postgres-to-supabase";
  const missing = p.extensions.filter(name => !p.availableExtensions.includes(name));
  const checks = [
    check("Postgres version", p.targetMajor >= p.sourceMajor,
      "Compare both servers. Rehearse upgrades, encoding, locale and collation changes. Stop on downgrades.",
      "SELECT current_setting('server_version'), current_setting('server_encoding'), current_setting('lc_collate');"),
    check("Schema inventory", p.schemaReady,
      "Inventory all dependencies. These steps cover reviewed public tables only. Plan separate transfers for other schemas, large objects, unlogged tables and materialized views. Freeze DDL before staging.",
      `SELECT n.nspname, c.relname, c.relkind, c.relpersistence
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
ORDER BY 1, 2;
SELECT count(*) AS large_objects FROM pg_largeobject_metadata;`),
    check("Extensions", !missing.length,
      (missing.length ? `Missing on target: ${missing.join(", ")}. ` : "") +
      "Compare source versions with target availability. Provision matching extensions in the right schemas first. Verify pgvector (vector), uuid-ossp, pgcrypto and pg_stat_statements preload. Resolve unlisted extensions before confirming schema readiness.",
      "SELECT extname, extversion, extnamespace::regnamespace FROM pg_extension;\nSELECT name, default_version FROM pg_available_extensions;\nSHOW shared_preload_libraries;"),
    check("Ownership and privileges", p.rolesReady,
      "Map owners and default grants explicitly. Keep superuser and BYPASSRLS privileges away from app roles." +
      (supabase ? " Preserve Supabase-managed roles. Test anon and authenticated separately. Confine service_role to trusted backend processes." : ""),
      "SELECT rolname, rolsuper, rolbypassrls, rolreplication FROM pg_roles;\nSELECT grantee, table_name, privilege_type FROM information_schema.table_privileges WHERE table_schema = 'public';"),
    check("Row-level security", p.rlsReady,
      "Rehearse allowed and denied reads and writes as each client role. Verify tenant isolation, owner bypass, views and SECURITY DEFINER functions. Keep APIs closed until grant and policy tests pass.",
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, p.policyname, p.roles, p.cmd
FROM pg_class c LEFT JOIN pg_policies p ON p.schemaname = 'public' AND p.tablename = c.relname
WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p');`),
    check("Storage and buckets", p.bucketsReady,
      "Inventory object keys, versions, access rules and content checksums. Copy bytes separately and verify private access." +
      (supabase ? " Use Storage APIs. Restoring storage metadata alone leaves objects missing." : ""),
      supabase ? "SELECT id, public FROM storage.buckets;\nSELECT bucket_id, count(*) FROM storage.objects GROUP BY bucket_id;" : undefined),
    check("Connection pooling", p.pooler === "direct" || p.poolerTested,
      "Use direct TLS connections for migration. Budget server connections. For PgBouncer or Supavisor test transaction versus session mode, prepared statements, search_path and RLS session state across requests."),
  ];
  if (method === "logical") {
    checks.push(
      check("Logical replication", p.logicalEnabled,
        "Check wal_level = logical, free slots, senders, subscription workers and WAL disk alerts. Verify the publisher account can replicate and read every row without RLS filtering.",
        "SHOW wal_level;\nSHOW max_replication_slots;\nSHOW max_wal_senders;\nSHOW max_logical_replication_workers;\nSELECT slot_name, active, restart_lsn FROM pg_replication_slots;"),
      check("Replica identity", p.replicaIdentityReady,
        "Confirm primary keys or suitable replica identity on every published table and partition for UPDATE and DELETE. Rehearse DDL changes or choose dump.",
        `SELECT c.relname, c.relreplident, i.indisprimary, i.indisreplident
FROM pg_class c LEFT JOIN pg_index i ON i.indrelid = c.oid AND (i.indisprimary OR i.indisreplident)
WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p');`),
    );
  } else if (p.method === "auto") {
    checks.push({
      name: "Offline copy",
      status: "warning",
      guidance: "Logical replication or replica identity is unavailable. The dump path keeps writes paused for the entire copy.",
    });
  }
  return checks;
}

/** Pure rehearsal. Every pass reflects operator input, never an observed live check. */
export function generatePlaybook(input: unknown): Playbook {
  const profile = parseProfile(input);
  const method = selectMethod(profile);
  const estimate = estimateWindow(profile, method);
  const preflight = method === "blue-green"
    ? [
        check("Rollback compatibility", profile.schemaReady, "Both versions must read and write the shared schema, queue messages and session format. Defer destructive changes."),
        check("Service identity", profile.rolesReady, "Verify scoped credentials, secret references, health checks and worker permissions on green."),
      ]
    : databaseChecks(profile, method);
  preflight.push(check("Write freeze budget", estimate.freezeMinutes <= profile.maxFreezeMinutes,
    "Time a full rehearsal. Reduce lag or improve throughput if the estimate exceeds the approved window. Reserve time for rollback."));
  return {
    dryRun: true,
    profile,
    method,
    ready: preflight.every(item => item.status !== "blocker"),
    estimate,
    preflight,
    ...(method === "blue-green" ? applicationSteps() : databaseSteps(method, profile.target === "postgres-to-supabase")),
  };
}
