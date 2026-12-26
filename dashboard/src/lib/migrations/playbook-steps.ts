import type { Playbook } from "./playbook-types";

type Runbook = Pick<Playbook, "phases" | "verification" | "abortCriteria" | "rollback">;
type Phase = Playbook["phases"][number];

// All snippets are static. The libpq service names are local operator
// configuration. No user-supplied identifier or secret enters a shell or SQL.
const source = "'service=sy_source sslmode=verify-full'";
const target = "'service=sy_target sslmode=verify-full'";
const dump = `umask 077
pg_dump --dbname=${source} --format=custom --schema=public --no-owner --no-privileges --no-publications --no-subscriptions`;
const restore = `pg_restore --dbname=${target} --single-transaction --exit-on-error --no-owner --no-privileges --use-list=reviewed.list`;

function archive(schemaOnly: boolean): Phase {
  const file = schemaOnly ? "schema.dump" : "frozen.dump";
  return {
    title: schemaOnly ? "Stage the target schema online" : "Copy the frozen database",
    steps: [
      "Use the target major version of the Postgres client tools. Run each command separately, stopping on any error.",
      "After dumping, inspect the archive list and SQL privately. Treat a dump as executable code. Stop on unexpected functions, roles or external dependencies.",
      "Save the approved list as reviewed.list. Omit creation of an existing public schema and any pre-provisioned objects. Resolve conflicts in rehearsal. Restore only into the isolated target with empty application tables.",
      "Apply the reviewed ownership, RLS and grant map immediately. Verify default privileges on newly restored objects before admitting any client.",
    ],
    commands: [
      `${dump}${schemaOnly ? " --schema-only" : ""} --file=${file}`,
      `pg_restore --list ${file} > archive.list`,
      `pg_restore --file=inspect.sql --no-owner --no-privileges ${file}`,
      `${restore} ${file}`,
    ],
  };
}

const replicate: Phase = {
  title: "Start a single logical replication stream",
  steps: [
    "Have the DBA configure the sy_publisher libpq service on the subscriber for a scoped replication account and verified TLS. Verify subscription ownership and authentication support. If the host requires inline credentials, use the dump path.",
    "On the source, review every permanent public table before publishing. The psql block quotes catalog identifiers and includes each physical partition separately. Confirm the list exactly matches the approved inventory and includes the marker.",
    "On the target, create the subscription outside a transaction. Keep application writers disconnected and avoid DDL on both systems. Monitor disk space and source slot retention during the initial copy.",
    "Wait for every expected table to reach state r and for replication errors to clear before scheduling the freeze.",
  ],
  commands: [
    `-- Source, in psql with ON_ERROR_STOP enabled
SET search_path = pg_catalog;
SELECT 'CREATE PUBLICATION sy_cutover FOR TABLE ' ||
       string_agg(format('ONLY public.%I', relname), ', ' ORDER BY oid)
FROM pg_catalog.pg_class
WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relpersistence = 'p'
HAVING count(*) > 0
\\gexec
SELECT schemaname, tablename FROM pg_publication_tables WHERE pubname = 'sy_cutover';`,
    `-- Target
CREATE SUBSCRIPTION sy_cutover CONNECTION 'service=sy_publisher sslmode=verify-full'
  PUBLICATION sy_cutover WITH (copy_data = true);`,
    `-- Target
SELECT r.srrelid::regclass, r.srsubstate
FROM pg_subscription_rel r JOIN pg_subscription s ON s.oid = r.srsubid
WHERE s.subname = 'sy_cutover' AND s.subdbid = (SELECT oid FROM pg_database WHERE datname = current_database());`,
  ],
};

const freeze: Phase = {
  title: "Start the write freeze",
  steps: [
    "Record the abort deadline and start the timer. Keep reads on the source. Put all APIs into read-only mode and stop workers, scheduled jobs, migrations, storage uploads and inbound webhooks.",
    "Fence all source writer identities at the connection layer and drain existing writer sessions, including connection pools. Preserve only audited read access, migration access and replication.",
    "Confirm that no writer session or prepared transaction remains. Stop if another producer can write. Keep target application writes disabled.",
  ],
  commands: [
    `-- Source, as an operator with session visibility
SELECT pid, usename, application_name, state, xact_start
FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid();
SELECT gid, prepared FROM pg_prepared_xacts WHERE database = current_database();`,
  ],
};

const catchUp: Phase = {
  title: "Prove catch-up and stop replication",
  steps: [
    "Record the source fence LSN. Commit the one permitted marker write in autocommit mode after all application transactions have drained.",
    "Recheck table readiness. Require the marker on the target and its replication origin remote_lsn at or beyond the source fence. A received WAL position alone does not prove apply.",
    "Disable the subscription only after confirming both checks. Wait until its workers have stopped and monitor retained WAL while the slot is inactive.",
    "Logical replication omits sequences. Compare source and target sequence state using the checklist. On the isolated target synchronize each sequence from the frozen source using the final psql template with bound variables, then verify again.",
  ],
  commands: [
    `-- Source
SELECT pg_current_wal_insert_lsn() AS fence_lsn;
INSERT INTO public.sy_cutover_marker (id) VALUES (1);`,
    `-- Target
SELECT id FROM public.sy_cutover_marker WHERE id = 1;
SELECT o.remote_lsn FROM pg_replication_origin_status o
JOIN pg_subscription s ON o.external_id = 'pg_' || s.oid::text
WHERE s.subname = 'sy_cutover' AND s.subdbid = (SELECT oid FROM pg_database WHERE datname = current_database());`,
    `-- Target, after catch-up
ALTER SUBSCRIPTION sy_cutover DISABLE;
SELECT pid FROM pg_stat_subscription WHERE subname = 'sy_cutover' AND pid IS NOT NULL;`,
    `-- Target, bind the reviewed sequence_name, last_value and is_called in psql
SELECT pg_catalog.setval(pg_catalog.format('public.%I', :'sequence_name')::regclass,
                         :'last_value'::bigint, :'is_called'::boolean);`,
  ],
};

// Digest fixed-size ordered batches instead of building a table-sized string.
// A left join retains empty tables. ONLY avoids counting child rows twice.
// psql sends each formatted statement directly as SQL, not as a meta-command.
const checksumSql = `\\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path = pg_catalog;
SET LOCAL row_security = off;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL DateStyle = 'ISO, YMD';
SET LOCAL IntervalStyle = 'iso_8601';
SET LOCAL bytea_output = 'hex';
SET LOCAL extra_float_digits = 3;
SELECT format($verify$
  WITH digests AS (
    SELECT sha256(convert_to(row_to_json(t.*)::text, 'UTF8')) AS h FROM ONLY public.%I AS t
  ), numbered AS (
    SELECT h, (row_number() OVER (ORDER BY h) - 1) / 10000 AS batch FROM digests
  ), checks AS (
    SELECT batch, count(*) AS n, sha256(string_agg(h, ''::bytea ORDER BY h)) AS hash
    FROM numbered GROUP BY batch
  )
  SELECT %L AS relation, coalesce(sum(n) OVER (), 0) AS row_count, batch, hash
  FROM (VALUES (1)) AS seed(x) LEFT JOIN checks ON true ORDER BY batch
$verify$, relname, relname)
FROM pg_class
WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
ORDER BY relname COLLATE "C"
\\gexec
COMMIT;`;

const verification: Playbook["verification"] = [
  {
    title: "Compare table inventories, exact row counts and SHA-256 hashes",
    instructions: "Run in psql against both frozen databases with full row visibility. Require the complete approved table list and identical counts and hashes for every batch. Empty tables return zero rows counted and a null hash. Investigate any serialization or schema differences before proceeding.",
    sql: checksumSql,
  },
  {
    title: "Check every sequence",
    instructions: "In psql compare names, last values and called flags on both sides. Verify increments, cached ranges and collision-free next values without calling nextval.",
    sql: `\\set ON_ERROR_STOP on
SET search_path = pg_catalog;
SELECT format('SELECT %L AS sequence_name, last_value, is_called FROM public.%I', relname, relname)
FROM pg_catalog.pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'S'
ORDER BY relname COLLATE "C"
\\gexec`,
  },
  {
    title: "Confirm object integrity and access",
    instructions: "Finish the frozen object delta through storage APIs. Compare key inventories, versions, sizes and content digests. Verify authorized reads and denied cross-tenant access, signed URL behavior, role grants and pool isolation.",
    sql: "",
  },
];

export function databaseSteps(method: "logical" | "dump", supabase: boolean): Runbook {
  const logical = method === "logical";
  return {
    phases: [
      {
        title: supabase ? "Prepare self-hosted Supabase" : "Prepare the replacement Postgres cluster",
        steps: [
          "Resolve all blockers before proceeding. Rehearse against a disposable clone, test a backup restore, and record the previous release, route weights, job ownership and secret version IDs for rollback.",
          "Use distinct clusters. Configure sy_source and sy_target as direct TLS libpq services with private credential files. Verify each endpoint and database identity. Open interactive SQL sessions with psql -X -v ON_ERROR_STOP=1 and set search_path to pg_catalog. Use a new private encrypted directory with restrictive permissions for all archives and review files.",
          supabase
            ? "Bootstrap the self-hosted open-source Supabase stack privately. Keep the gateway and client roles fenced. Preserve auth, storage, extensions and other managed schemas. Review exposed schemas, default grants, RLS, service_role access and Supavisor settings."
            : "Provision the target privately. Match extensions, collations, role mappings and pool settings. Keep application clients disconnected.",
          "Pre-copy bucket contents through storage APIs. Approve the complete public schema scope and any separate transfer procedures before freezing DDL.",
          ...(logical ? ["Reserve unused sy_cutover names. Create the empty marker on the source under a restricted owner with no client grants before taking the schema dump."] : []),
        ],
        commands: [
          `psql -X -v ON_ERROR_STOP=1 -d ${source} -c 'SELECT current_database(), current_user, inet_server_addr(), version();'`,
          `psql -X -v ON_ERROR_STOP=1 -d ${target} -c 'SELECT current_database(), current_user, inet_server_addr(), version();'`,
          ...(logical ? ["-- Source, before schema export\nCREATE TABLE public.sy_cutover_marker (id integer PRIMARY KEY);"] : []),
        ],
      },
      ...structuredClone(logical ? [archive(true), replicate, freeze, catchUp] : [freeze, archive(false)]),
      {
        title: "Verify and switch reads",
        steps: [
          "Complete the entire verification checklist with both sides fenced. Confirm query plans and statistics after the load. Require operator sign-off and time left for reversal.",
          "Point the canary at the target secret version and recycle its pools. Exercise read-only health, tenant permissions and storage. Compare latency and errors against the agreed baseline.",
          "Move reads to the target, drain stale pools and confirm that all services use the target. Both databases must still reject application writes. This is the last instant rollback point.",
        ],
        commands: [],
      },
      {
        title: "Commit the cutover",
        steps: [
          "After explicit approval, enable writes on the target alone. Verify a controlled write and read-back. Resume exactly one worker group, then schedulers, uploads and webhooks. Check retries and duplicate jobs.",
          "Keep the source fenced. Monitor errors, latency, queue depth and storage. Take a target backup and retain source recovery evidence through the agreed rollback horizon.",
          ...(logical ? ["After approval retire the disabled subscription and its source slot, then the publication and marker tables. Confirm WAL retention returns to normal."] : []),
        ],
        commands: [],
      },
    ],
    verification: structuredClone(verification),
    abortCriteria: [
      "Stop on an unresolved preflight blocker, failed command, unaccounted writer, missing object, row count or hash mismatch, sequence drift or access policy failure.",
      ...(logical ? ["Stop on apply errors, missing marker, unconfirmed LSN, unexpected table state or unsafe WAL retention."] : []),
      "Abort before the write freeze budget runs out, reserving the rehearsed rollback time. Stop if health, latency or error rates breach the agreed thresholds.",
    ],
    rollback: [
      "Stop traffic changes. Fence target writers, jobs and uploads, drain pools and preserve logs and recovery positions. Keep the source fenced while checking for target writes.",
      "Before any target application write, restore the saved source secret versions, release and route weights. Recycle all pools, verify source reads and confirm no client still points to the target.",
      "If the target accepted writes or the evidence is uncertain, skip the instant switch. Keep both sides fenced. Snapshot both sides, reverse-sync or reconcile every target delta including sequences, jobs and objects, and repeat verification before routing back to source.",
      ...(logical ? [
        "Before resuming source writes, disable any sy_cutover subscription on the target and verify its workers stopped. Record the slot name and monitor retained WAL on the source. After approval retire the migration subscription, confirm its slot is gone and remove the migration publication and marker tables.",
      ] : []),
      "After the source is confirmed authoritative, restore its writer access only, smoke test a write and resume a single worker and scheduler fleet. Monitor retries, errors and replication slots. Preserve the isolated target for investigation.",
    ],
  };
}

export function applicationSteps(): Runbook {
  return {
    phases: [
      {
        title: "Prepare green",
        steps: [
          "Record the blue release, secret references, route weights and worker ownership. Keep blue warm and verify the shared schema supports both versions.",
          "Deploy green privately with workers and timers disabled. Run readiness, authentication and read-only canary tests. Complete the verification checklist.",
        ],
        commands: [],
      },
      {
        title: "Switch traffic",
        steps: [
          "Start the window, pause mutating requests and drain blue workers and queues. Keep reads live. Send 5% of reads to green, then 50%, then 100% if each health gate passes.",
          "Drain blue connections. Enable green writes and a single green worker group. Verify read-back, queue progress and error rates before retiring blue.",
        ],
        commands: [],
      },
    ],
    verification: [
      { title: "Readiness and identity", instructions: "Verify health checks, tenant access, sessions and secret references on both versions.", sql: "" },
      { title: "Compatible state", instructions: "Prove both releases can consume the same data, job and event formats. Rehearse reversal and duplicate delivery handling.", sql: "" },
    ],
    abortCriteria: ["Abort on a failed check, queue backlog, duplicate worker, incompatible write, exceeded freeze budget or breach of the agreed latency or error thresholds."],
    rollback: [
      "Pause incoming writes. Stop green workers and schedulers, drain requests and retain evidence of processed jobs.",
      "Confirm blue can read all new data and events. Reconcile incompatible writes under the fence before rollback.",
      "Restore the recorded blue secret references, release and route weights. Verify blue reads. Enable blue writes and workers once, then monitor errors and queue recovery.",
    ],
  };
}
