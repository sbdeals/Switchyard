// Disposable, operator-driven PostgreSQL drill. The caller owns SSH routing,
// fencing the web tier, and final cleanup. Never promote on a lost heartbeat.
import { randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";

const image = "postgres@sha256:33f923b05f64ca54ac4401c01126a6b92afe839a0aa0a52bc5aeb5cc958e5f20";
const data = "/var/lib/postgresql/data";
const ports = { windows: 49801, mac: 49802, linux: 49803 };
const hosts = Object.keys(ports);
const check = (value, message) => { if (!value) throw Error(message); };
const valid = host => check(hosts.includes(host), "Unknown trial host.");
const desktop = host => check(host === "windows" || host === "mac", "Only desktops can lead this drill.");
const app = host => "syha_" + host;
const localPort = host => host === "linux" ? ports.linux : 5432;
const syncNames = replicas => `FIRST ${replicas.length} (${replicas.map(app).join(",")})`;
const peers = host => hosts.filter(other => other !== host);
const options = ["--pull=never", "--platform", "linux/amd64", "--tmpfs", "/tmp:mode=1777",
  "--tmpfs", "/var/run/postgresql:uid=999,gid=999,mode=0700"];
const lsn = value => {
  check(/^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/.test(value), "Missing WAL position.");
  const [high, low] = value.split("/");
  return BigInt("0x" + high + low.padStart(8, "0"));
};

const init = `umask 077
test -z "$(ls -A "$PGDATA")"
head -c 48 /dev/urandom | base64 > /tmp/initialize
chown postgres:postgres /tmp/initialize
gosu postgres initdb -D "$PGDATA" --data-checksums --locale=C.UTF-8 --encoding=UTF8 --auth-local=peer --auth-host=scram-sha-256 --pwfile=/tmp/initialize
cat > "$PGDATA/pg_hba.conf" <<'HBA'
local all postgres peer
host replication syha_repl all scram-sha-256
host postgres authenticator all scram-sha-256
HBA
cat >> "$PGDATA/postgresql.conf" <<'CONFIG'
shared_buffers = '32MB'
max_connections = 40
wal_level = replica
wal_keep_size = '128MB'
max_wal_size = '256MB'
hot_standby = on
wal_sender_timeout = '15s'
wal_receiver_timeout = '15s'
wal_receiver_status_interval = '1s'
wal_retrieve_retry_interval = '1s'
recovery_target_timeline = 'latest'
synchronous_commit = remote_apply
include_if_exists = 'syha.conf'
CONFIG`;

// During a handoff the surviving desktop has just the Linux replica.
// No blank or wildcard configuration can ever satisfy the application guard.
const policies = [["linux"], peers("windows"), peers("mac")];
function schema(auth, repl) {
  return `SET log_statement='none';
SET log_min_error_statement='panic';
SET password_encryption='scram-sha-256';
BEGIN;
CREATE ROLE syha_repl LOGIN REPLICATION PASSWORD '${repl}';
CREATE ROLE authenticator LOGIN NOINHERIT PASSWORD '${auth}';
CREATE ROLE web_anon NOLOGIN;
GRANT web_anon TO authenticator;
REVOKE ALL ON DATABASE postgres FROM PUBLIC;
GRANT CONNECT ON DATABASE postgres TO authenticator;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO authenticator, web_anon;
CREATE TABLE public.entries(id uuid PRIMARY KEY, note text NOT NULL);
GRANT SELECT,INSERT ON public.entries TO web_anon;
CREATE FUNCTION public.writer_ready() RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE required text[];
BEGIN
  required := CASE current_setting('synchronous_standby_names')
    ${policies.map(set => `WHEN '${syncNames(set)}' THEN ARRAY['${set.map(app).join("','")}']`).join("\n    ")}
    ELSE NULL END;
  IF pg_is_in_recovery() OR current_setting('synchronous_commit') IS DISTINCT FROM 'remote_apply'
    OR required IS NULL OR cardinality(required) <> (
      SELECT count(DISTINCT application_name) FROM pg_stat_replication WHERE usename='syha_repl'
        AND state='streaming' AND sync_state='sync' AND application_name=ANY(required)
    ) THEN RAISE SQLSTATE 'PT503' USING MESSAGE='Synchronous replicas unavailable';
  END IF;
  RETURN true;
END;$$;
CREATE FUNCTION public.check_writes() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF coalesce(current_setting('request.method',true),'') NOT IN ('GET','HEAD','OPTIONS') THEN
    PERFORM public.writer_ready();
  END IF;
END;$$;
REVOKE ALL ON FUNCTION public.check_writes(),public.writer_ready() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.check_writes(),public.writer_ready() TO web_anon,authenticator;
COMMIT;`;
}

const report = `SELECT json_build_object(
  'recovery', pg_is_in_recovery(),
  'systemId', (SELECT system_identifier::text FROM pg_control_system()),
  'lsn', CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn() ELSE pg_current_wal_flush_lsn() END,
  'wal', CASE WHEN NOT pg_is_in_recovery() THEN pg_walfile_name(pg_current_wal_lsn()) END,
  'timeline', coalesce((SELECT received_tli FROM pg_stat_wal_receiver), (SELECT timeline_id FROM pg_control_checkpoint())),
  'synchronousCommit',current_setting('synchronous_commit'),
  'synchronousStandbyNames',current_setting('synchronous_standby_names'),
  'receiver',(SELECT status FROM pg_stat_wal_receiver),
  'receiverPort',(SELECT sender_port FROM pg_stat_wal_receiver),
  'replicas',coalesce((SELECT json_agg(json_build_object('application',application_name,'state',state,
    'sync',sync_state,'replay',replay_lsn) ORDER BY application_name) FROM pg_stat_replication
    WHERE usename='syha_repl'),'[]'::json));`;

export function createTrio(io, runId) {
  check(typeof runId === "string" && /^[0-9a-f]{12}$/.test(runId), "Invalid PostgreSQL trial identifier.");
  const auth = randomBytes(32).toString("hex"), repl = randomBytes(32).toString("hex");
  const name = host => { valid(host); return `syha-${runId}-pg-${host}`; };
  const network = host => { valid(host); return host === "linux" ? "host" : `syha-${runId}-net-${host}`; };
  const volume = host => name(host) + "-data";
  const labels = ["--label","dev.switchyard.trial=syha","--label","dev.switchyard.pg-trio=" + runId];
  const ids = new Map();
  let writer, system, observation, required = [];
  function docker(host, args, input = "", quiet = false) {
    valid(host);
    try { return io.docker(host, args, input, quiet); }
    catch (error) {
      if (quiet) return null;
      if (input.includes(auth) || input.includes(repl)) throw Error("Private PostgreSQL bootstrap failed on " + host);
      throw error;
    }
  }
  function owned(host, kind) {
    const ref = kind === "container" ? name(host) : kind === "volume" ? volume(host) : network(host);
    const format = kind === "container"
      ? "{{json .Config.Labels}}|{{.Id}}|{{.State.Status}}|{{.HostConfig.RestartPolicy.Name}}|{{.State.ExitCode}}|{{.State.Running}}|{{.State.StartedAt}}"
      : "{{json .Labels}}";
    const result = docker(host, [kind, "inspect", "--format", format, ref], "", true);
    if (result === null) return null;
    const [tags, id, status, restart, exit, running, started] = result.split("|");
    const values = JSON.parse(tags);
    check(values?.["dev.switchyard.trial"] === "syha" && values["dev.switchyard.pg-trio"] === runId,
      "Refusing an unrelated " + kind + " on " + host);
    if (kind === "container") check(/^[a-f0-9]{64}$/.test(id) && (!ids.has(host) || ids.get(host) === id),
      "Trial container identity changed.");
    return { id, status, restart, exit, running, started };
  }
  const mount = host => ["--mount", `type=volume,source=${volume(host)},target=${data},volume-nocopy`];
  function setup(host, step, script, input = "") {
    docker(host, ["run", "--rm", "-i", "--name", name(host) + "-" + step, ...labels, ...options,
      "--network", step === "seed" ? network(host) : "none", ...mount(host),
      "--entrypoint", "sh", image, "-ceu", script], input);
  }
  function fresh(host) {
    check(!owned(host, "container") && !owned(host, "volume"), "Trial requires an empty destination.");
    if (host !== "linux" && !owned(host, "network")) {
      docker(host, ["network","create","--driver","bridge","--opt",
        "com.docker.network.bridge.host_binding_ipv4=127.0.0.1", ...labels, network(host)]);
      check(owned(host, "network"), "Missing dedicated bridge.");
    }
    docker(host, ["volume","create", ...labels, volume(host)]);
    check(owned(host, "volume"), "Volume ownership check failed.");
    setup(host, "empty", 'test -z "$(ls -A "$PGDATA")"; chown postgres:postgres "$PGDATA"; chmod 700 "$PGDATA"');
  }
  function exec(host, args, input = "", quiet = false) {
    check(ids.has(host), "Missing trial container.");
    return docker(host, ["exec", "-i", "--user", "postgres", ids.get(host), ...args], input, quiet);
  }
  function sql(host, statement, quiet = false) {
    return exec(host, ["psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-p", String(localPort(host)),
      "-U", "postgres", "-d", "postgres"], statement + "\n", quiet);
  }
  async function until(fn, reason) {
    for (let attempt = 0; attempt < 60; attempt++) {
      const result = await fn();
      if (result) return result;
      await wait(500);
    }
    throw Error(reason);
  }
  async function start(host) {
    const publish = host === "linux" ? [] : ["--publish", `127.0.0.1:${ports[host]}:5432`];
    const id = docker(host, ["run", "-d", ...options, ...labels, "--name", name(host),
      "--network", network(host), ...publish, "--restart=no", "--read-only", "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges", "--memory", "512m", "--cpus", "1",
      "--user", "postgres", ...mount(host), "--entrypoint", "postgres", image, "-D", data,
      "-c", "listen_addresses=" + (host === "linux" ? "127.0.0.1" : "*"), "-p", String(localPort(host))]);
    check(/^[a-f0-9]{64}$/.test(id), "Missing container ID.");
    ids.set(host, id);
    check(owned(host, "container")?.restart === "no", "Automatic restart must be disabled.");
    await until(() => sql(host, "SELECT 1;", true) === "1", "PostgreSQL startup failed on " + host);
  }
  async function metadata(host) {
    const row = JSON.parse(sql(host, report));
    check(/^\d+$/.test(row.systemId) && (!system || row.systemId === system), "Wrong PostgreSQL system.");
    if (row.wal) row.timeline = parseInt(row.wal.slice(0, 8), 16);
    delete row.wal;
    return { host, name: name(host), ...row };
  }
  function configure(host, contents) {
    exec(host, ["sh", "-ceu", `umask 077
cat > "$PGDATA/syha.conf.new"
mv "$PGDATA/syha.conf.new" "$PGDATA/syha.conf"
pg_ctl reload -D "$PGDATA"`], contents + "\n");
  }
  const endpoint = (host, source) => `host=${host === "linux" ? "127.0.0.1" : "host.docker.internal"} port=${ports[source]} user=syha_repl sslmode=disable connect_timeout=8`;
  const receiving = (host, source) => `primary_conninfo = '${endpoint(host, source)} application_name=${app(host)} passfile=${data}/syha.pass'
synchronous_standby_names = '${syncNames(["linux"])}'`;
  async function attached(host, source) {
    const leader = await metadata(source);
    check(!leader.recovery, "Expected writable source.");
    return until(async () => {
      const row = await metadata(host);
      return row.recovery && row.receiver === "streaming" && row.receiverPort === ports[source] &&
        row.timeline === leader.timeline && row.lsn && lsn(row.lsn) >= lsn(leader.lsn) && row;
    }, "Standby did not reach the new primary timeline.");
  }
  async function primary(host) {
    desktop(host);
    check(!writer && !system && !ids.size, "Cannot initialize a second primary.");
    fresh(host);
    setup(host, "init", init);
    await start(host);
    sql(host, schema(auth, repl));
    writer = host;
    system = (await metadata(host)).systemId;
    configure(host, `synchronous_standby_names = '${syncNames(peers(host))}'`);
    return until(async () => {
      const row = await metadata(host);
      return row.synchronousStandbyNames === syncNames(peers(host)) && row.synchronousCommit === "remote_apply" && row;
    }, "Initial sync policy did not take effect.");
  }
  async function standby(host, source) {
    valid(host); desktop(source);
    check(source === writer && host !== source, "Invalid backup direction.");
    check(!(await metadata(source)).recovery, "Expected a primary.");
    fresh(host);
    // A finite drill uses retained WAL, without persistent slots that would
    // carry the former writer's identity across a promotion.
    setup(host, "seed", `umask 077
test -z "$(ls -A "$PGDATA")"
export PGPASSFILE=/tmp/replication.pass
cat > "$PGPASSFILE"
chown postgres:postgres "$PGPASSFILE"
remote=$(gosu postgres psql -XAtw -d '${endpoint(host,source)} replication=true' -c IDENTIFY_SYSTEM | cut -d '|' -f 1)
test "$remote" = "${system}"
gosu postgres pg_basebackup -w -d '${endpoint(host,source)}' -D "$PGDATA" -c fast -X stream
gosu postgres pg_verifybackup --exit-on-error "$PGDATA"
gosu postgres cp "$PGPASSFILE" "$PGDATA/syha.pass"
gosu postgres chmod 600 "$PGDATA/syha.pass"
cat > "$PGDATA/syha.conf" <<'RECEIVER'
${receiving(host, source)}
RECEIVER
chown postgres:postgres "$PGDATA/syha.conf"
gosu postgres touch "$PGDATA/standby.signal"`, "*:*:*:syha_repl:" + repl + "\n");
    await start(host);
    return attached(host, source);
  }
  async function ready(host, replicas) {
    desktop(host);
    check(host === writer && Array.isArray(replicas) && replicas.includes("linux") &&
      replicas.length === new Set(replicas).size && replicas.every(peer => peers(host).includes(peer)),
      "Invalid synchronous replica set.");
    const set = peers(host).filter(peer => replicas.includes(peer));
    check(!(await metadata(host)).recovery, "Cannot configure a standby as a writer.");
    for (const peer of set) await attached(peer, host);
    const policy = syncNames(set);
    if (policy !== syncNames(required)) disarm();
    configure(host, `synchronous_standby_names = '${policy}'`);
    const row = await until(async () => {
      const state = await metadata(host);
      return state.synchronousStandbyNames === policy && state.synchronousCommit === "remote_apply" &&
        set.every(peer => state.replicas.some(r => r.application === app(peer) && r.state === "streaming" && r.sync === "sync")) && state;
    }, "All required synchronous replicas must be streaming.");
    check(sql(host, "SET SESSION AUTHORIZATION authenticator; SET ROLE web_anon; SET request.method='POST'; SELECT public.check_writes(); SELECT public.writer_ready();") === "t",
      "PostgREST write guard is closed.");
    required = set;
    return row;
  }
  async function rows(host) {
    return JSON.parse(sql(host, "SELECT coalesce(json_agg(e ORDER BY id),'[]'::json) FROM (SELECT id,note FROM public.entries) e;"));
  }
  async function fenced(host) {
    valid(host);
    const state = owned(host, "container");
    return !!state && ids.get(host) === state.id && state.status === "exited" && state.running === "false" &&
      state.restart === "no" && state.exit === "137" && (observation?.host !== host ||
        (observation.id === state.id && observation.started === state.started));
  }
  function disarm(host = writer) {
    if (!observation || observation.host !== host) return false;
    observation = undefined;
    return true;
  }
  // Record evidence while healthy. No kill, role change or replication policy
  // change is needed. An independent crash may subsequently satisfy fenced().
  async function arm(host) {
    desktop(host);
    check(host === writer && required.length === 2, "Only arm a fully replicated writer.");
    disarm(host);
    const state = owned(host, "container");
    check(state?.restart === "no" && state.status === "running" && state.running === "true" && state.started,
      "Writer is not running with restart disabled.");
    const leader = await metadata(host);
    check(!leader.recovery && leader.synchronousCommit === "remote_apply" &&
      Number.isSafeInteger(leader.timeline) && leader.timeline > 0 && lsn(leader.lsn) > 0n &&
      leader.synchronousStandbyNames === syncNames(required) &&
      required.every(peer => leader.replicas.some(r => r.application === app(peer) && r.sync === "sync" && r.state === "streaming")),
      "Required replicas are not synchronous.");
    // Keep only immutable scalars. A caller may annotate its returned report.
    observation = Object.freeze({ host, id: state.id, started: state.started, lsn: leader.lsn,
      timeline: leader.timeline, candidateId: ids.get(required.find(peer => peer !== "linux")) });
    return leader;
  }
  // Fault injection is optional and supplies no promotion evidence itself.
  async function kill(host) {
    desktop(host);
    if (!observation) await arm(host);
    const state = owned(host, "container");
    check(observation?.host === host && state?.id === observation.id && state.started === observation.started &&
      state.restart === "no" && state.status === "running" && state.running === "true", "Armed writer changed.");
    docker(host, ["container", "kill", "--signal=SIGKILL", state.id]);
    await until(() => fenced(host), "Writer was not fenced.");
    return true;
  }
  async function promote(host) {
    desktop(host);
    const seen = observation;
    check(seen && seen.host === writer && seen.host !== host && required.includes(host) &&
      seen.candidateId === ids.get(host) && await fenced(seen.host), "Old primary is not fenced.");
    const candidate = owned(host, "container");
    check(candidate?.id === seen.candidateId && candidate.status === "running" && candidate.running === "true" &&
      candidate.restart === "no", "Candidate identity or restart policy changed.");
    const row = await metadata(host);
    check(row.recovery && row.timeline === seen.timeline && row.synchronousCommit === "remote_apply" &&
      row.synchronousStandbyNames === syncNames(["linux"]) && lsn(row.lsn) >= lsn(seen.lsn), "Candidate is behind or unsafe.");
    check(await fenced(seen.host) && observation === seen, "Old primary restarted or observation expired.");
    // Consume the observation exactly once, including on an ambiguous RPC failure.
    disarm(seen.host);
    check(sql(host, "SELECT pg_promote(true, 60);") === "t", "Promotion did not complete.");
    const promoted = await until(async () => {
      const next = await metadata(host);
      return !next.recovery && next.timeline > seen.timeline && next.synchronousCommit === "remote_apply" &&
        next.synchronousStandbyNames === syncNames(["linux"]) && lsn(next.lsn) >= lsn(seen.lsn) && next;
    }, "New timeline unavailable.");
    writer = host;
    required = [];
    return promoted;
  }
  async function follow(host, source) {
    desktop(source);
    check(host === "linux" && source === writer && (await metadata(host)).recovery, "Invalid timeline switch.");
    configure(host, receiving(host, source));
    return attached(host, source);
  }
  // Stop the actual third replica. Closing an SSH control channel alone
  // can leave established TCP streams carrying replication traffic.
  async function withoutLinux(work) {
    const host = "linux", state = owned(host, "container");
    check(required.length === 2 && state?.id && state.id === ids.get(host) &&
      state.status === "running" && state.restart === "no" && (await metadata(host)).recovery,
      "Expected the running trial standby on Linux.");
    disarm();
    docker(host, ["container", "stop", "--timeout", "15", state.id]);
    try {
      const stopped = owned(host, "container");
      check(stopped?.status === "exited" && stopped.running === "false" && stopped.restart === "no",
        "Linux trial standby did not stop.");
      return await work();
    } finally {
      const stopped = owned(host, "container");
      check(stopped?.status === "exited" && stopped.restart === "no", "Linux trial standby changed.");
      docker(host, ["container", "start", state.id]);
      await until(() => sql(host, "SELECT 1;", true) === "1", "Linux restart failed.");
      await attached(host, writer);
    }
  }
  async function remove(host) {
    valid(host);
    const existing = owned(host, "container");
    const disk = owned(host, "volume");
    const bridge = host !== "linux" && owned(host, "network");
    disarm();
    if (existing) docker(host, ["container", "rm", "--force", existing.id]);
    ids.delete(host);
    if (disk) docker(host, ["volume", "rm", volume(host)]);
    if (bridge && !docker(host, ["container", "ls", "-aq", "--filter", "network=" + network(host)])) {
      docker(host, ["network", "rm", network(host)]);
    }
  }
  // Expose the credential to the local web adapter without serializing it
  // alongside the controller in a trial report.
  const api = { primary, standby, ready, arm, disarm, kill, fenced, promote, follow, withoutLinux, rows, metadata, remove, name, network };
  return Object.defineProperty(api, "auth", { value: auth });
}
