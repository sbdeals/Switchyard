#!/usr/bin/env node
// Run on Windows after pg-provision verify: postgrest-provision.mjs up | verify.
// After the writer_ready migration: reload-schema, then writers-up or writers-verify.
// The two original APIs remain attached to the local database. Each writer
// connects to the other host's primary via its dedicated private tunnel.
// Never pull images, change networks, start unrelated containers or send a write.
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const image = "postgrest/postgrest@sha256:54000f24847d01a2c2302e0041cf0618b875c57fb48507d743cfa9aaa50bf43c";
const network = "syha-isolated";
const hosts = {
  windows: ["syha-pg-w", "syha-pg-b-w"],
  mac: ["syha-pg-m", "syha-pg-b-m"],
};
const host = process.platform === "win32" ? "windows" : "mac";
const dockerBin = host === "mac" ? "/Applications/Docker.app/Contents/Resources/bin/docker" : "docker.exe";
const check = (ok, message) => { if (!ok) throw new Error(message); };
const stat = file => lstatSync(file, { throwIfNoEntry: false });
const directory = () => join(host === "windows" ? process.env.LOCALAPPDATA :
  join(homedir(), "Library", "Application Support"), "Switchyard", "Cluster", "ha-trial");

// The Mac receives this file alone over stdin. Share this guard with the
// Windows PostgreSQL controller without requiring a checkout on the Mac.
export function desktopArgs(args) {
  return ["--context", "desktop-linux", ...args];
}

export function requireDesktop(machine, run, home) {
  const endpoint = run("context", "inspect", "desktop-linux", "--format", "{{.Endpoints.docker.Host}}");
  const local = machine === "windows" ? endpoint === "npipe:////./pipe/dockerDesktopLinuxEngine" :
    machine === "mac" && home?.startsWith("/") && endpoint === "unix://" + home + "/.docker/run/docker.sock";
  check(local, "Expected the local Docker Desktop endpoint on " + machine + ".");
}

function docker(...args) {
  const result = spawnSync(dockerBin, desktopArgs(args),
    { encoding: "utf8", windowsHide: true, timeout: 45000, maxBuffer: 256 * 1024 });
  // Docker diagnostics must not disclose private paths or connection strings.
  check(result.status === 0, host + " Docker " + args[0] + " failed. Check the trial resources.");
  return result.stdout.trim();
}

function privateText(path, length) {
  const info = stat(path);
  check(info?.isFile() && info.nlink === 1 && info.size === length &&
    (host === "windows" || !(info.mode & 0o077)), "Expected a private trial credential.");
  return readFileSync(path, "utf8");
}

export function endpoints(machine, root) {
  return hosts[machine].map((db, i) => {
    const id = ["w", "m"][i];
    return { db, id, name: "syha-web-" + id, port: 49624 + i, primary: machine === (i ? "mac" : "windows"),
      auth: join(root, "pg-" + id + "-auth.txt"), uri: join(root, "postgrest-" + id + "-uri.txt") };
  });
}

export function writerEndpoint(machine, root) {
  const i = machine === "mac" ? 0 : 1;
  const standby = endpoints(machine, root)[i];
  return { ...standby, name: "syha-writer-" + standby.id, port: 49626 + i, forward: 49621 + 2 * i,
    uri: join(root, "postgrest-writer-" + standby.id + "-uri.txt") };
}

// PostgREST reads @file at startup. Only this one trial credential is mounted,
// never the containing directory, the companion keys, or a password in argv.
function credential(entry, action) {
  const password = privateText(entry.auth, 64);
  check(/^[a-f0-9]{64}$/.test(password), "Invalid trial password format.");
  const target = entry.forward ? "host.docker.internal:" + entry.forward : entry.db + ":5432";
  const uri = `postgresql://authenticator:${password}@${target}/switchyard`;
  if (!stat(entry.uri) && !entry.exists && action === "check") return;
  if (!stat(entry.uri) && !entry.exists && action === "up") writeFileSync(entry.uri, uri, { mode: 0o600, flag: "wx", flush: true });
  check(privateText(entry.uri, uri.length) === uri, "Trial URI does not match its credential.");
}

const settings = [
  "PGRST_DB_URI=@/switchyard-uri", "PGRST_DB_ANON_ROLE=web_anon",
  "PGRST_DB_PRE_REQUEST=public.check_writes", "PGRST_DB_SCHEMAS=public",
  "PGRST_DB_CHANNEL_ENABLED=false", "PGRST_DB_CONFIG=false", "PGRST_OPENAPI_MODE=disabled",
  "PGRST_DB_POOL=4", "PGRST_LOG_LEVEL=error",
];
export function runArgs(entry, owner, user) {
  check(!/[,\r\n"]/.test(entry.uri), "Unsupported trial path.");
  return ["run", "--detach", "--pull=never", "--name", entry.name, "--network", network,
    "--label", "dev.switchyard.trial=syha", "--label", "dev.switchyard.pg-owner=" + owner,
    "--publish", "127.0.0.1:" + entry.port + ":3000", "--restart", "unless-stopped",
    "--read-only", "--security-opt", "no-new-privileges", "--cap-drop", "ALL", "--log-driver", "none",
    "--cpus", "1", "--memory", "256m", "--user", String(user),
    "--mount", "type=bind,source=" + entry.uri + ",target=/switchyard-uri,readonly",
    ...settings.flatMap(s => ["--env", s]), image];
}

function owned(labels, owner) {
  return labels?.["dev.switchyard.trial"] === "syha" && labels["dev.switchyard.pg-owner"] === owner;
}
function inspect(name, owner) {
  // Limit inspect output to the named trial containers and approved fields.
  const fields = [".Config.Labels", ".State.Running", ".NetworkSettings.Networks", ".Id"];
  const values = docker("container", "inspect", "--format", fields.map(f => "{{json " + f + "}}").join("\n"), name)
    .split(/\r?\n/).map(line => JSON.parse(line));
  const [labels, running, networks, id] = values;
  check(owned(labels, owner) && running && Object.keys(networks).length === 1 && networks[network] && /^[a-f0-9]{64}$/.test(id),
    "Missing, stopped or unowned trial container: " + name);
  return id;
}
export function hasCredentialMount(entry, mounts) {
  const mount = mounts?.[0];
  return mounts?.length === 1 && mount?.Type === "bind" && mount.RW === false &&
    mount.Source === entry.uri && mount.Destination === "/switchyard-uri";
}
function verify(entry, owner) {
  const id = inspect(entry.name, owner);
  const fields = [".Config.Image", ".HostConfig.PortBindings", ".Mounts", ".Config.Env"];
  const [pinned, ports, mounts, vars] = docker("container", "inspect", "--format",
    fields.map(f => "{{json " + f + "}}").join("\n"), id).split(/\r?\n/).map(line => JSON.parse(line));
  const bind = ports["3000/tcp"];
  check(pinned === image && Object.keys(ports).length === 1 && bind?.length === 1 &&
    bind[0].HostIp === "127.0.0.1" && bind[0].HostPort === String(entry.port) &&
    hasCredentialMount(entry, mounts) &&
    settings.every(value => vars.includes(value)), "Unexpected API configuration: " + entry.name);
  return id;
}

// Verify the receiver's slot, destination and source system ID without printing
// either ID or copying the standby's existing replication password file.
function checkTunnel(entry, id) {
  const sql = (db, query) => docker("exec", "--user", "postgres", id, "psql", "-XqAtw", "-d", db, "-c", query);
  const expected = sql("switchyard", `SELECT system_identifier FROM pg_control_system(), pg_stat_wal_receiver
    WHERE pg_is_in_recovery() AND status='streaming' AND slot_name='syha_${entry.id}'
    AND sender_host='host.docker.internal' AND sender_port=${entry.forward}
    AND has_function_privilege('web_anon','public.writer_ready()','EXECUTE')`);
  check(/^\d+$/.test(expected), "Trial receiver or writer policy is not ready.");
  const endpoint = "host=host.docker.internal port=" + entry.forward +
    " user=syha_repl replication=true connect_timeout=5 sslmode=disable passfile=/var/lib/postgresql/data/standby.pass";
  const actual = sql(endpoint, "IDENTIFY_SYSTEM").split("|")[0];
  check(expected === actual, "Tunnel targets a different database system.");
}

function probe(port, mode = "entries") {
  const path = mode === "entries" ? "/entries?limit=0" : "/rpc/writer_ready";
  return new Promise(resolve => {
    get({ hostname: "127.0.0.1", port, path, agent: false, signal: AbortSignal.timeout(2000) }, res => {
      let body = "";
      res.on("data", chunk => { if (body.length + chunk.length > 1024) res.destroy(); else body += chunk; });
      res.on("end", () => {
        if (mode === "standby") {
          try { resolve(res.statusCode === 503 && JSON.parse(body).code === "PT503"); } catch { resolve(false); }
        } else resolve(res.statusCode === 200 && body.trim() === (mode === "writer" ? "true" : "[]"));
      });
      res.on("close", () => resolve(false));
      res.on("error", () => resolve(false));
    }).on("error", () => resolve(false));
  });
}

async function local(command, owner) {
  requireDesktop(host, docker, homedir());
  const writers = command.startsWith("writers-");
  const action = command.replace(/^writers-/, "");
  const root = directory();
  check(stat(root)?.isDirectory() && (host === "windows" || !(stat(root).mode & 0o077)), "Missing private trial directory.");
  check(owned(JSON.parse(docker("network", "inspect", "--format", "{{json .Labels}}", network)), owner),
    "Unexpected trial network owner.");
  const arch = host === "windows" ? "amd64" : "arm64";
  check(docker("image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", image) === "linux/" + arch,
    "Missing native PostgREST trial image.");
  const entries = writers ? [writerEndpoint(host, root)] : endpoints(host, root);
  for (const entry of entries) {
    const dbId = inspect(entry.db, owner);
    if (writers) {
      checkTunnel(entry, dbId);
      const primary = endpoints(host, root).find(api => api.primary);
      verify(primary, owner);
      check(await probe(primary.port, "writer"), "Local primary is not ready for writes.");
    }
    if (action === "reload-schema" || action === "check-schema") {
      const ready = docker("exec", "--user", "postgres", dbId, "psql", "-XqAtw", "-d", "switchyard", "-c",
        "SELECT has_function_privilege('web_anon','public.writer_ready()','EXECUTE')");
      check(ready === "t", "Install the writer readiness function before reloading PostgREST.");
    }
    const present = docker("container", "ls", "-a", "--filter", "name=^/" + entry.name + "$", "--format", "{{.Names}}");
    if (present) verify(entry, owner);
    else check(action === "check" || action === "up", "Missing API: " + entry.name);
    entry.exists = Boolean(present);
    if (action !== "up" || entry.exists) credential(entry, action);
  }
  if (action === "check" || action === "check-schema") return;
  for (const entry of entries) {
    if (!entry.exists) {
      credential(entry, action);
      docker(...runArgs(entry, owner, host === "windows" ? 1000 : process.getuid()));
    }
    const id = verify(entry, owner);
    const reload = action === "reload-schema";
    if (reload) docker("container", "kill", "--signal=USR1", id);
    const mode = writers ? "writer" : reload ? (entry.primary ? "writer" : "standby") : "entries";
    let ready = false;
    for (let attempt = 0; attempt < 30 && !(ready = await probe(entry.port, mode)); attempt++) await delay(500);
    check(ready, host + " " + entry.name + " did not pass its " + mode + " probe.");
    const result = mode === "entries" ? "/entries?limit=0: 200 []" :
      "/rpc/writer_ready: " + (mode === "writer" ? "200 true" : "503 PT503");
    console.log(host, entry.name, "127.0.0.1:" + entry.port, "->", entry.forward ? "verified primary tunnel" : entry.db, "GET", result);
  }
}

function mac(action, owner) {
  // Only program text and a non-secret ownership UUID travel via stdin.
  const input = readFileSync(new URL(import.meta.url), "utf8") +
    `\nawait local(${JSON.stringify(action)}, ${JSON.stringify(owner)});\n`;
  const job = spawnSync("ssh.exe", ["-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
    "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no", "-o", "ControlPath=none", "-o", "ConnectTimeout=8",
    "macmini", "/opt/homebrew/bin/node --input-type=module -"], { input, encoding: "utf8", timeout: 150000, windowsHide: true });
  if (job.stdout) process.stdout.write(job.stdout);
  check(job.status === 0, "Mac API " + action + " failed. " + (job.stderr?.match(/^Error: [^\r\n]+/m)?.[0] || ""));
}

if (import.meta.main && process.platform === "win32") {
  try {
    const [action, ...extra] = process.argv.slice(2);
    check(["up", "verify", "reload-schema", "writers-up", "writers-verify"].includes(action) && !extra.length,
      "Expected up, verify, reload-schema, writers-up or writers-verify.");
    const owner = privateText(join(directory(), "pg-owner.txt"), 36);
    check(/^[a-f0-9-]{36}$/.test(owner), "Invalid trial owner.");
    const before = { up: "check", "writers-up": "writers-check", "reload-schema": "check-schema" }[action];
    if (before) { await local(before, owner); mac(before, owner); }
    await local(action, owner);
    mac(action, owner);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
