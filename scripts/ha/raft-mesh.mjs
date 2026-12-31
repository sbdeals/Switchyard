// Run from Windows with an external, path-only JSON profile. Each desktop
// authenticates directly to the Linux voter. No private key crosses hosts.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { drill } from "./raft-drill.mjs";
import { argsFor, release, sums } from "./raft-voters.mjs";

const ports = [49701, 49702, 49703, 49711, 49712, 49713];
const hex = n => n.toString(16).toUpperCase();
export const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const shell = script => "/bin/sh -c " + quote(script);
const options = (...settings) => settings.flatMap(value => ["-o", value]);
const forward = (flag, port) => [flag, "127.0.0.1:" + port + ":127.0.0.1:" + port];
export const common = ["-T", ...options("BatchMode=yes", "StrictHostKeyChecking=yes", "ExitOnForwardFailure=yes",
  "ForwardAgent=no", "ForwardX11=no", "GatewayPorts=no", "ControlMaster=no", "ControlPath=none",
  "ConnectTimeout=12", "ServerAliveInterval=5", "ServerAliveCountMax=3", "UpdateHostKeys=no")];

function paths(side, windows) {
  const pattern = windows ? /^[A-Za-z]:[\\/]/ : /^\//;
  for (const file of [side.key, side.knownHosts]) {
    assert(typeof file === "string" && pattern.test(file) && !/["%$`\x00-\x1f]/.test(file)
      && !file.split(/[\\/]/).includes(".."), "Specify absolute private-key and known-hosts file paths.");
  }
  assert(side.key !== side.knownHosts, "SSH credentials must use separate files.");
}

export function linuxSSH(side, linux) {
  // OpenSSH can fall back to default identities when an -i file is missing.
  // An explicit IdentityFile option keeps even a missing key exclusive.
  return ["-F", "none", ...common, "-p", String(linux.port ?? 22),
    ...options('IdentityFile="' + side.key.replaceAll("\\", "/") + '"', "CertificateFile=none"),
    ...options("IdentitiesOnly=yes", "IdentityAgent=none", "PreferredAuthentications=publickey",
      "GlobalKnownHostsFile=none", 'UserKnownHostsFile="' + side.knownHosts.replaceAll("\\", "/") + '"',
      "VerifyHostKeyDNS=no", "PasswordAuthentication=no", "KbdInteractiveAuthentication=no")];
}

// Refuse a server that widens a remote SSH listener to a wildcard address.
export function sockets(os, selected, present) {
  assert(["mac", "linux"].includes(os) && selected.every(n => Number.isInteger(n) && n > 0 && n <= 65535));
  const mac = os === "mac";
  const list = mac ? "netstat -an -p tcp" : "cat /proc/net/tcp && { test ! -e /proc/net/tcp6 || cat /proc/net/tcp6; }";
  return ["table=$(" + list + ")", ...selected.map(n => {
    const filter = mac ? '$1 ~ /^tcp/ && $6 == "LISTEN" && $4 ~ /[.]' + n + '$/ {print $4}'
      : '$4 == "0A" && $2 ~ /:' + hex(n) + '$/ {print $2}';
    const desired = present ? (mac ? "127.0.0.1." + n : "0100007F:" + hex(n)) : "";
    return 'found=$(echo "$table" | awk ' + quote(filter) + ') || exit 1; test "$found" = ' + quote(desired);
  })];
}

function linuxVoter(linux, token) {
  const base = "etcd-" + release + "-linux-amd64", archive = base + ".tar.gz";
  return [
    "umask 077", "test ! -L " + linux.stage, "cd " + linux.stage,
    "test ! -L etcd && test -f etcd || exit 1",
    'echo "' + sums.SHA256SUMS + '  SHA256SUMS" | sha256sum -c - >/dev/null',
    'echo "' + sums[archive] + "  " + archive + '" | sha256sum -c - >/dev/null',
    "tar -xOf " + archive + " " + base + "/etcd | cmp - etcd",
    "mkdir " + token, "cd " + token,
    "/usr/bin/env -i PATH=/usr/bin:/bin ../etcd " + argsFor("vps", token).join(" ") + " </dev/null >vps.log 2>&1 &",
    "pid=$!",
    'stop() { if test "/proc/$pid/exe" -ef ../etcd; then kill -KILL "$pid" 2>/dev/null || :; fi; wait "$pid" 2>/dev/null || :; }',
    "trap stop EXIT", "trap 'exit 1' HUP TERM INT", "sleep 1", 'kill -0 "$pid"',
  ];
}

export function validateProfile(config, requireStages = true) {
  const { windows, mac, linux, macAlias } = config;
  assert.equal(macAlias, "macmini", "Use the same pinned alias as the desktop drill.");
  paths(windows, true);
  paths(mac, false);
  if (requireStages) {
    assert(/^[A-Za-z]:[\\/].+[\\/]switchyard-raft-[a-f0-9]{32}$/.test(windows.stage));
    for (const stage of [mac.stage, linux.stage]) assert(/^\/tmp\/switchyard-raft\.[A-Za-z0-9]{8}$/.test(stage));
  }
  assert(typeof linux.host === "string" && /^[a-z0-9][a-z0-9.-]{0,252}$/i.test(linux.host));
  assert(typeof linux.user === "string" && /^[a-z_][a-z0-9_.-]{0,63}$/i.test(linux.user));
  const port = linux.port ?? 22;
  assert(Number.isInteger(port) && port > 0 && port <= 65535);
  return config;
}

export function plan(config, token) {
  const { windows, mac, linux, macAlias } = validateProfile(config);
  argsFor("vps", token);
  const address = linux.user + "@" + linux.host;
  const windowsLogin = linuxSSH(windows, linux);
  const macLogin = linuxSSH(mac, linux);
  const noForwards = options("ClearAllForwardings=yes");
  function session(id, lines) {
    return shell(["set -eu", ...lines, "echo READY-" + id + "-" + token, "IFS= read -r finish || :"].join("\n"));
  }
  const nested = ["/usr/bin/ssh", ...macLogin, ...forward("-L", 49703), ...forward("-R", 49702),
    address, session("mac-linux", sockets("linux", [49702], true))];
  const links = [
    { id: "windows-mac", args: [...common, ...forward("-L", 49702), ...forward("-L", 49712),
      ...forward("-R", 49701), macAlias, session("windows-mac", sockets("mac", [49701], true))] },
    { id: "mac-linux", args: [...common, ...noForwards, macAlias, "exec " + nested.map(quote).join(" ")] },
    { id: "windows-linux", args: [...windowsLogin, ...forward("-L", 49703), ...forward("-L", 49713),
      ...forward("-R", 49701), address, session("windows-linux", [
        ...sockets("linux", [49701, 49702], true), ...sockets("linux", [49703, 49713], false),
        ...linuxVoter(linux, token),
      ])] },
  ];
  const check = os => shell(["set -eu", ...sockets(os, ports, false), "echo CLEAR-" + token].join("\n"));
  const probes = [
    { id: "mac", args: [...common, ...noForwards, macAlias, check("mac")] },
    { id: "linux", args: [...windowsLogin, ...noForwards, address, check("linux")] },
  ];
  return { links, probes };
}

function timeout(promise, ms, message) {
  let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(Error(message)), ms); });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

// The control pipe stays open for exactly the lifetime of its own SSH child.
// Remote EOF stops the Linux voter and the nested Mac-to-Linux session.
export function openSSH({ id, args }, marker, launch = spawn) {
  const ssh = join(process.env.SystemRoot ?? "C:/Windows", "System32", "OpenSSH", "ssh.exe");
  const child = launch(ssh, args, { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
  child.stdin.on("error", () => {});
  let buffer = "", acknowledged = false;
  const done = new Promise(resolve => {
    child.once("error", () => resolve(false));
    child.once("close", code => resolve(code === 0 && acknowledged));
  });
  const ready = new Promise((resolve, reject) => {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", data => {
      buffer = (buffer + data).slice(-4096);
      if (buffer.split(/\r?\n/).includes(marker)) { acknowledged = true; resolve(); }
    });
    done.then(() => reject(Error(id + " did not confirm readiness.")));
  });
  async function close() {
    child.stdin.end("stop\n");
    try { assert(await timeout(done, 15000, id + " SSH close timed out."), id + " did not close cleanly."); }
    catch (error) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      throw error;
    }
  }
  return { ready: timeout(ready, 35000, id + " SSH setup timed out."), done, close };
}

async function localPorts() {
  for (const port of ports) await new Promise((resolve, reject) => {
    const listener = createServer(socket => socket.destroy());
    listener.once("error", reject);
    listener.listen({ host: "127.0.0.1", port, exclusive: true }, () => listener.close(resolve));
  });
}

async function checkClean(probes, token, open, checkLocal) {
  const checks = await Promise.allSettled([checkLocal(), ...probes.map(async spec => {
    const probe = open(spec, "CLEAR-" + token);
    try { await probe.ready; }
    finally { await probe.close(); }
  })]);
  const failures = checks.filter(check => check.status === "rejected").map(check => check.reason);
  if (failures.length) throw new AggregateError(failures, "Failed to confirm free drill ports.");
}

export async function runMesh(config, { open = openSSH, run = drill, checkLocal = localPorts, signal,
  token = "sy-ha-" + randomBytes(12).toString("hex") } = {}) {
  const { links, probes } = plan(config, token);
  const sessions = [], errors = [];
  const connection = new AbortController();
  const stop = signal ? AbortSignal.any([signal, connection.signal]) : connection.signal;
  let closing = false, report;
  stop.throwIfAborted();
  await checkClean(probes, token, open, checkLocal);
  try {
    for (const spec of links) {
      stop.throwIfAborted();
      const session = open(spec, "READY-" + spec.id + "-" + token);
      sessions.push(session);
      session.done.then(() => { if (!closing) connection.abort(Error(spec.id + " closed during drill.")); });
      await session.ready;
    }
    stop.throwIfAborted();
    report = await run({ mode: "mesh", stage: config.windows.stage, mac: config.mac.stage, token, signal: stop });
    stop.throwIfAborted();
  } catch (error) { errors.push(error); }
  finally {
    closing = true;
    for (const session of sessions.reverse()) {
      try { await session.close(); }
      catch (error) { errors.push(error); }
    }
    try { await checkClean(probes, token, open, checkLocal); }
    catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "Raft drill or SSH cleanup failed. Inspect the reported step.");
  return { ...report, cleanup: "All six drill ports clear on all three hosts." };
}

if (import.meta.main) {
  const [file, ...extra] = process.argv.slice(2);
  assert(process.platform === "win32" && file && !extra.length, "Run on Windows with one external mesh JSON file.");
  const info = lstatSync(file);
  assert(info.isFile() && info.size <= 16384);
  const config = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  const controller = new AbortController();
  for (const event of ["SIGINT", "SIGTERM"]) process.on(event, () => controller.abort(Error("Interrupted")));
  console.log(JSON.stringify(await runMesh(config, { signal: controller.signal })));
}
