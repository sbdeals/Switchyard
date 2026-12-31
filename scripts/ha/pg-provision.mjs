#!/usr/bin/env node
// Isolated two-host lab. Run from Windows after the two localhost tunnels are up.
// Node 24, OpenSSH with the pinned macmini alias, Docker Desktop on both hosts.
// node scripts/ha/pg-provision.mjs prepare | primary | standby | status | migrate | verify | all [windows|mac]
// status only reads. verify inserts and removes a unique probe row in each trial.
// migrate refreshes the two fixed guard functions on an enrolled synchronous pair.
// When PostgREST notifications are disabled, reload its schema cache separately.
// No promotion, asynchronous fallback, volume cleanup or use of existing applications.
// Both hosts must have the pinned image below (docker --context desktop-linux pull --platform linux/amd64 <image>).
// Each host's 127.0.0.1:49621 and :49623 must forward securely to the other
// host's 127.0.0.1:49620 and :49622, respectively. Never expose these ports.
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, lstatSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { desktopArgs, requireDesktop } from "./postgrest-provision.mjs";

const macDocker = "/Applications/Docker.app/Contents/Resources/bin/docker";
const ssh = ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oForwardAgent=no",
  "-oClearAllForwardings=yes", "-oControlPath=none", "-oConnectTimeout=8", "macmini"];
const image = "postgres@sha256:33f923b05f64ca54ac4401c01126a6b92afe839a0aa0a52bc5aeb5cc958e5f20";
const manifest = "sha256:da8cf245a60506e50a0a8cbb0f39c559ca622d92490605b67fcadc74ca1ea8e4";
const network = "syha-isolated", data = "/var/lib/postgresql/data";
const pairs = [
  { id: "w", primary: "windows", names: { windows: "syha-pg-w", mac: "syha-pg-m" }, port: 49620 },
  { id: "m", primary: "mac", names: { mac: "syha-pg-b-m", windows: "syha-pg-b-w" }, port: 49622 },
];
const directory = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Switchyard", "Cluster", "ha-trial");
const macDirectory = 'd="$HOME/Library/Application Support/Switchyard/Cluster/ha-trial"';
const [action, selected] = process.argv.slice(2);
const preparing = action === "prepare" || action === "all";
const groups = pairs.filter(p => !selected || p.primary === selected);
const check = (ok, message) => { if (!ok) throw Error(message); };
const exists = file => lstatSync(file, { throwIfNoEntry: false });
const quote = arg => "'" + String(arg).replaceAll("'", "'\\''") + "'";
const other = host => host === "mac" ? "windows" : "mac";
const slot = p => "syha_" + p.id;
const app = p => p.names[other(p.primary)].replaceAll("-", "_");
const file = (p, kind) => "pg-" + p.id + "-" + kind + ".txt";
let owner, docker;

// Never pass secrets on argv, in inspectable Docker environment variables or in errors.
function execute(program, args, input = "", quiet = false) {
  const result = spawnSync(program, args, { windowsHide: true, input, encoding: "utf8", timeout: 180000 });
  if (result.status !== 0) {
    if (quiet) return null;
    const safe = input ? "" : (result.stderr || "").replace(/[0-9a-f]{64}/ig, "[digest]").trim().slice(-600);
    throw Error("Command failed on " + (program === "ssh" ? "Mac" : "Windows") + ". " + safe);
  }
  return result.stdout.trim();
}
const mac = (command, input, quiet) => execute("ssh", [...ssh, command], input, quiet);
// Check both endpoints before the first write, including when prepare is skipped.
export function trialDocker(run) {
  const command = (host, args, input, quiet) => {
    const scoped = desktopArgs(args);
    return host === "mac"
      ? run("ssh", [...ssh, [macDocker, ...scoped].map(quote).join(" ")], input, quiet)
      : run("docker.exe", scoped.map(String), input, quiet);
  };
  requireDesktop("windows", (...args) => command("windows", args));
  const home = run("ssh", [...ssh, 'printf %s "$HOME"']);
  requireDesktop("mac", (...args) => command("mac", args), home);
  return command;
}
const labels = () => ["--label", "dev.switchyard.trial=syha", "--label", "dev.switchyard.pg-owner=" + owner];
function owned(host, type, name) {
  const prefix = type === "container" ? ".Config.Labels" : ".Labels";
  const result = docker(host, [type, "inspect", "--format", "{{json " + prefix + "}}", name], "", true);
  if (result === null) return false;
  const tags = JSON.parse(result);
  check(tags?.["dev.switchyard.pg-owner"] === owner && tags["dev.switchyard.trial"] === "syha",
    "Refusing to reuse unrelated " + type + " " + name);
  return true;
}
function localFile(name, generate) {
  const path = join(directory, name);
  if (!exists(path) && preparing) {
    writeFileSync(path, generate(), { mode: 0o600, flag: "wx", flush: true });
  }
  const info = exists(path);
  check(info?.isFile() && info.nlink === 1 && info.size <= 64, "Expected a private trial file. Run prepare first.");
  return readFileSync(path, "utf8");
}
function secret(p, kind) {
  const value = localFile(file(p, kind), () => randomBytes(32).toString("hex"));
  check(/^[a-f0-9]{64}$/.test(value), "Incorrect trial credential format.");
  return value;
}
function prepare() {
  for (const host of ["windows", "mac"]) {
    const arch = docker(host, ["image", "inspect", "--platform", "linux/amd64", image,
      "--format", "{{.Id}} {{.Os}}/{{.Architecture}}"]);
    check(arch === manifest + " linux/amd64", "Load the pinned linux/amd64 postgres:16 digest on " + host + ".");
    for (const p of groups) {
      const name = p.names[host];
      const running = owned(host, "container", name);
      const storage = owned(host, "volume", name + "-data");
      if (running || storage) {
        check(exists(join(directory, file(p,"auth"))) && exists(join(directory, file(p,"repl"))),
          "A credential for an existing trial is missing. Refusing to generate a replacement.");
      }
      if (!running) {
        const listeners = host === "mac"
          ? mac(`/usr/sbin/lsof -nP -iTCP:${p.port} -sTCP:LISTEN || test "$?" = 1`)
          : execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
            "Get-NetTCPConnection -State Listen | Where-Object LocalPort -eq " + p.port]);
        check(!listeners, "Port " + p.port + " is already in use on " + host + ".");
      }
    }
    if (!owned(host, "network", network)) {
      docker(host, ["network", "create", "--driver", "bridge", "--opt",
        "com.docker.network.bridge.host_binding_ipv4=127.0.0.1", ...labels(), network]);
      check(owned(host, "network", network), "Network ownership check failed.");
    }
  }
  for (const p of groups) {
    secret(p, "repl");
    const pass = secret(p, "auth");
    mac(`set -eu; umask 077; ${macDirectory}
      if test ! -e "$d"; then mkdir -m 700 "$d"; fi
      test -d "$d" && test ! -L "$d" && test "$(/usr/bin/stat -f %Lp "$d")" = 700 || exit 1
      f="$d/${file(p,"auth")}"
      if test -e "$f"; then
        test -f "$f" && test ! -L "$f" && test "$(/usr/bin/stat -f %Lp "$f")" = 600 || exit 1
        /usr/bin/cmp -s "$f" -
      else
        set -C; cat > "$f"
      fi`, pass);
    console.log("Private PostgREST credential ready on both trial hosts:", file(p, "auth"));
  }
}

const volume = name => ["--mount", `type=volume,source=${name}-data,target=${data},volume-nocopy`];
const platform = ["--platform", "linux/amd64", "--pull=never"];
const scratch = ["--tmpfs", "/tmp:mode=1777", "--tmpfs", "/var/run/postgresql:uid=999,gid=999,mode=0700"];
function setup(host, p, operation, command, input) {
  const name = p.names[host];
  return docker(host, ["run", "-i", "--rm", "--name", name + "-" + operation, ...platform, ...labels(),
    "--network", operation === "copy" ? network : "none", ...volume(name), ...scratch,
    "--entrypoint", "sh", image, "-ceu", command], input);
}
function provision(host, p) {
  const name = p.names[host];
  check(owned(host, "network", network), "Run prepare first.");
  if (owned(host, "container", name)) {
    check(owned(host, "volume", name + "-data"), "Unexpected existing data volume.");
    return false;
  }
  if (!owned(host, "volume", name + "-data")) {
    docker(host, ["volume", "create", ...labels(), name + "-data"]);
    check(owned(host, "volume", name + "-data"), "Volume ownership check failed.");
  }
  setup(host, p, "empty", 'test -z "$(ls -A "$PGDATA")"; chown postgres:postgres "$PGDATA"; chmod 700 "$PGDATA"');
  return true;
}
function start(host, p) {
  const name = p.names[host];
  docker(host, ["run", "-d", ...platform, ...labels(), "--name", name, "--network", network,
    "--publish", "127.0.0.1:" + p.port + ":5432", "--restart", "unless-stopped",
    "--read-only", "--security-opt", "no-new-privileges", "--cap-drop", "ALL",
    "--cpus", "1", "--memory", "512m", "--user", "postgres", ...volume(name), ...scratch,
    "--entrypoint", "postgres", image, "-D", data]);
}
function sql(host, p, query, db = "switchyard", quiet = false) {
  return docker(host, ["exec", "-i", "--user", "postgres", p.names[host], "psql",
    "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", db], query + "\n", quiet);
}
async function until(fn, message) {
  for (let i = 0; i < 30; i++) {
    if (fn()) return;
    await wait(500);
  }
  throw Error(message);
}
const init = `umask 077
test -z "$(ls -A "$PGDATA")"
head -c 48 /dev/urandom | base64 > /tmp/initialize
chown postgres:postgres /tmp/initialize
gosu postgres initdb -D "$PGDATA" --data-checksums --locale=C.UTF-8 --encoding=UTF8 \\
  --auth-local=peer --auth-host=scram-sha-256 --pwfile=/tmp/initialize
cat > "$PGDATA/pg_hba.conf" <<'HBA'
local all postgres peer
host replication syha_repl all scram-sha-256
host switchyard authenticator all scram-sha-256
HBA
cat >> "$PGDATA/postgresql.conf" <<'CONFIG'
listen_addresses = '*'
shared_buffers = '32MB'
max_connections = 50
wal_level = replica
wal_keep_size = '64MB'
max_wal_size = '256MB'
max_slot_wal_keep_size = '512MB'
hot_standby = on
wal_sender_timeout = '15s'
wal_receiver_timeout = '15s'
wal_receiver_status_interval = '1s'
wal_retrieve_retry_interval = '1s'
synchronous_commit = remote_apply
CONFIG`;
// p always comes from the fixed pairs above. No caller-supplied SQL or identifiers.
const guards = p => `CREATE OR REPLACE FUNCTION public.writer_ready() RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF pg_is_in_recovery() OR current_setting('synchronous_commit') IS DISTINCT FROM 'remote_apply'
    OR NOT EXISTS (
      SELECT 1 FROM pg_stat_replication AS r
      JOIN pg_replication_slots AS s ON s.active_pid = r.pid
      WHERE r.application_name='${app(p)}' AND r.usename='syha_repl'
        AND r.state='streaming' AND r.sync_state='sync'
        AND s.slot_name='${slot(p)}' AND s.slot_type='physical' AND s.active
    ) THEN
    RAISE SQLSTATE 'PT503' USING MESSAGE='Synchronous replica unavailable';
  END IF;
  RETURN true;
END;
$$;
CREATE OR REPLACE FUNCTION public.check_writes() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF coalesce(current_setting('request.method',true),'') NOT IN ('GET','HEAD','OPTIONS') THEN
    PERFORM public.writer_ready();
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.writer_ready(), public.check_writes() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.writer_ready(), public.check_writes() TO authenticator, web_anon;
DO $guard$
BEGIN
  IF EXISTS (
    SELECT FROM pg_proc AS f
    CROSS JOIN LATERAL aclexplode(coalesce(f.proacl,acldefault('f',f.proowner))) AS acl
    WHERE f.oid IN ('public.writer_ready()'::regprocedure,'public.check_writes()'::regprocedure)
      AND (f.proowner <> 'postgres'::regrole OR
        acl.grantee NOT IN ('postgres'::regrole,'authenticator'::regrole,'web_anon'::regrole))
  ) THEN RAISE EXCEPTION 'Unexpected guard privileges'; END IF;
END;
$guard$;`;
const schema = p => `SET log_statement = 'none';
SET log_min_error_statement = 'panic';
SET password_encryption = 'scram-sha-256';
CREATE ROLE syha_repl LOGIN REPLICATION PASSWORD '${secret(p, "repl")}';
CREATE ROLE authenticator LOGIN NOINHERIT PASSWORD '${secret(p, "auth")}';
CREATE ROLE web_anon NOLOGIN;
GRANT web_anon TO authenticator;
CREATE DATABASE switchyard;
REVOKE ALL ON DATABASE switchyard FROM PUBLIC;
GRANT CONNECT ON DATABASE switchyard TO authenticator;
\\connect switchyard
BEGIN;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO authenticator, web_anon;
CREATE TABLE public.entries (id uuid PRIMARY KEY, body text NOT NULL);
GRANT SELECT, INSERT ON public.entries TO web_anon;
${guards(p)}
COMMIT;
ALTER SYSTEM SET synchronous_standby_names = 'FIRST 1 (${app(p)})';
SELECT pg_reload_conf();`;

async function primary(p) {
  const host = p.primary;
  if (provision(host, p)) {
    setup(host, p, "init", init);
    start(host, p);
    await until(() => sql(host, p, "SELECT 1;", "postgres", true) === "1", "Primary did not initialize.");
    sql(host, p, schema(p), "postgres");
  }
  await until(() => sql(host, p, "SELECT current_setting('synchronous_standby_names') FROM pg_class WHERE oid='public.entries'::regclass;",
    "switchyard", true) === "FIRST 1 (" + app(p) + ")", "Primary is not configured for the expected standby.");
  console.log(p.names[host], "primary has the application schema and requires remote_apply.");
}

async function standby(p) {
  const host = other(p.primary);
  check(owned(p.primary, "container", p.names[p.primary]), "Primary ownership check failed.");
  if (provision(host, p)) {
    const system = sql(p.primary, p, "SELECT system_identifier FROM pg_control_system();");
    check(/^\d+$/.test(system), "Missing source system identifier.");
    const endpoint = "host=host.docker.internal port=" + (p.port + 1) + " user=syha_repl sslmode=disable connect_timeout=6";
    const pass = "host.docker.internal:" + (p.port + 1) + ":*:syha_repl:" + secret(p, "repl") + "\n";
    setup(host, p, "copy", `umask 077
test -z "$(ls -A "$PGDATA")"
export PGPASSFILE=/tmp/replication.pass
cat > "$PGPASSFILE"
chown postgres:postgres "$PGPASSFILE"
source_id=$(gosu postgres psql -XAtw -d '${endpoint} replication=true' -c IDENTIFY_SYSTEM | cut -d '|' -f 1)
test "$source_id" = "${system}"
gosu postgres pg_basebackup -w -d '${endpoint}' -D "$PGDATA" -c fast -X stream -C -S ${slot(p)}
gosu postgres pg_verifybackup --exit-on-error "$PGDATA"
gosu postgres cp "$PGPASSFILE" "$PGDATA/standby.pass"
gosu postgres chmod 600 "$PGDATA/standby.pass"
cat >> "$PGDATA/postgresql.auto.conf" <<'RECEIVER'
primary_conninfo = '${endpoint} application_name=${app(p)} passfile=${data}/standby.pass'
primary_slot_name = '${slot(p)}'
RECEIVER
gosu postgres touch "$PGDATA/standby.signal"`, pass);
    start(host, p);
  }
  await until(() => sql(p.primary, p, `SELECT count(*) FROM pg_stat_replication
    WHERE application_name='${app(p)}' AND state='streaming' AND sync_state='sync';`, "switchyard", true) === "1",
    "Standby did not join synchronously.");
  console.log(p.names[host], "standby is synchronous and streaming.");
}

async function migrate(p) {
  const host = p.primary, replica = other(host);
  // Verify both ownership labels, live roles, port bindings and replication
  // direction before executing the static migration on the primary alone.
  await verify(p, true);
  const system = "SELECT system_identifier FROM pg_control_system();";
  check(sql(host, p, system) === sql(replica, p, system), "Unexpected cluster identity.");
  const lsn = sql(host, p, `BEGIN;
    SET LOCAL lock_timeout='5s';
    SET LOCAL synchronous_commit='remote_apply';
    ${guards(p)}
    DO $$BEGIN PERFORM public.writer_ready(); END;$$;
    NOTIFY pgrst, 'reload schema';
    COMMIT;
    SELECT pg_current_wal_flush_lsn();`);
  check(/^[A-F0-9]{1,8}\/[A-F0-9]{1,8}$/.test(lsn), "Unexpected WAL position.");
  await until(() => sql(replica, p, `SELECT pg_is_in_recovery()
    AND pg_last_wal_replay_lsn() >= '${lsn}'::pg_lsn;`) === "t", "Guard migration has not replayed.");
  const definition = `SELECT pg_get_functiondef(f.oid), f.proacl::text, f.proconfig::text
    FROM pg_proc AS f WHERE f.oid IN ('public.writer_ready()'::regprocedure,'public.check_writes()'::regprocedure)
    ORDER BY f.proname;`;
  check(sql(host, p, definition) === sql(replica, p, definition), "Guard definitions differ after replay.");
  const access = `SET SESSION AUTHORIZATION authenticator; SET ROLE web_anon;`;
  check(sql(host, p, `${access} SELECT public.writer_ready();`) === "t", "Primary did not report ready.");
  for (const where of [host, replica]) {
    const grants = sql(where, p, `SELECT f.provolatile='s' AND f.prosecdef AND f.prorettype='boolean'::regtype
      AND 'search_path=pg_catalog' = ANY(f.proconfig)
      AND has_function_privilege('authenticator', f.oid, 'EXECUTE')
      AND has_function_privilege('web_anon', f.oid, 'EXECUTE')
      AND NOT has_function_privilege('syha_repl', f.oid, 'EXECUTE')
      FROM pg_proc AS f WHERE f.oid='public.writer_ready()'::regprocedure;`);
    check(grants === "t", "Writer readiness privileges changed.");
    // Exercise a mismatched commit policy solely in a read-only transaction
    // that is rolled back. The standby must refuse even with remote_apply.
    sql(where, p, `${access} BEGIN READ ONLY;
      ${where === host ? "SET LOCAL synchronous_commit='on';" : ""}
      SET LOCAL request.method='GET'; SELECT public.check_writes();
      SET LOCAL request.method='PATCH';
      DO $$BEGIN
        BEGIN PERFORM public.writer_ready(); RAISE EXCEPTION 'Unexpected ready writer';
        EXCEPTION WHEN SQLSTATE 'PT503' THEN NULL; END;
        BEGIN PERFORM public.check_writes(); RAISE EXCEPTION 'Unexpected mutation';
        EXCEPTION WHEN SQLSTATE 'PT503' THEN NULL; END;
      END;$$;
      ROLLBACK;`);
  }
  console.log(p.names[host], "->", p.names[replica], "writer_ready replayed through", lsn,
    "and verified primary true, standby PT503, mismatched commit policy PT503.");
}

async function verify(p, readOnly) {
  const host = p.primary, replica = other(host);
  for (const where of [host, replica]) {
    check(owned(where, "container", p.names[where]), "Unexpected container.");
    const binding = docker(where, ["port", p.names[where], "5432/tcp"]);
    check(binding === "127.0.0.1:" + p.port, "Unexpected port binding.");
    const grants = sql(where, p, `SELECT current_setting('synchronous_commit')='remote_apply'
      AND has_table_privilege('web_anon','public.entries','SELECT')
      AND has_table_privilege('web_anon','public.entries','INSERT')
      AND NOT has_table_privilege('web_anon','public.entries','DELETE')
      AND NOT has_table_privilege('web_anon','public.entries','UPDATE')
      AND has_schema_privilege('web_anon','public','USAGE')
      AND has_function_privilege('web_anon','public.check_writes()','EXECUTE')
      AND has_function_privilege('authenticator','public.check_writes()','EXECUTE')
      AND NOT has_function_privilege('syha_repl','public.check_writes()','EXECUTE')
      AND pg_is_in_recovery()=${where === replica};`);
    check(grants === "t", "Role or write policy check failed.");
  }
  const mode = sql(host, p, `SELECT state,sync_state FROM pg_stat_replication WHERE application_name='${app(p)}';`);
  check(mode === "streaming|sync", "Synchronous standby unavailable.");
  const receiver = sql(replica, p, "SELECT status,slot_name FROM pg_stat_wal_receiver;");
  check(receiver === "streaming|" + slot(p), "Receiver is not streaming from its assigned slot.");
  if (readOnly) {
    console.log(p.names[host], "->", p.names[replica], "streaming/sync, remote_apply, loopback only.");
    return;
  }
  const access = "SET SESSION AUTHORIZATION authenticator; SET ROLE web_anon;";
  sql(replica, p, `${access} SET request.method='POST';
    DO $$BEGIN PERFORM public.check_writes(); RAISE EXCEPTION 'unexpected standby writes';
    EXCEPTION WHEN SQLSTATE 'PT503' THEN NULL; END;$$;`);
  const id = randomUUID();
  const read = `${access} SET request.method='GET'; SELECT public.check_writes();
    SELECT count(*) FROM public.entries WHERE id='${id}' AND body='syha verification';`;
  sql(host, p, `${access} SET request.method='POST'; BEGIN;
    SELECT public.check_writes();
    INSERT INTO public.entries (id,body) VALUES ('${id}','syha verification'); COMMIT;`);
  try {
    check(sql(replica, p, read) === "1", "Committed entry not visible on standby.");
  } finally {
    sql(host, p, `DELETE FROM public.entries WHERE id='${id}' AND body='syha verification';`);
  }
  check(sql(replica, p, read) === "0", "Probe cleanup has not replayed.");
  console.log(p.names[host], "->", p.names[replica], "remote_apply verified, guard PT503, grants and loopback binding verified.");
}

async function main() {
  check(process.platform === "win32" && directory && groups.length && process.argv.length <= 4 &&
    ["prepare","primary","standby","status","migrate","verify","all"].includes(action),
    "Run on Windows with prepare, primary, standby, status, migrate, verify or all and an optional windows or mac group.");
  check(exists(join(directory, ".."))?.isDirectory(), "Private Switchyard Cluster root required.");
  docker = trialDocker(execute);
  if (preparing && !exists(directory)) mkdirSync(directory, 0o700);
  check(exists(directory)?.isDirectory(), "Expected a private trial folder.");
  owner = localFile("pg-owner.txt", randomUUID);
  check(/^[a-f0-9-]{36}$/.test(owner), "Invalid lab ownership identifier.");
  if (preparing) prepare();
  for (const p of groups) if (action === "migrate") await migrate(p);
  for (const p of groups) if (action === "primary" || action === "all") await primary(p);
  for (const p of groups) if (action === "standby" || action === "all") await standby(p);
  for (const p of groups) if (["verify","all","status"].includes(action)) await verify(p, action === "status");
}
if (import.meta.main) main().catch(error => { console.error(error.message); process.exitCode = 1; });
