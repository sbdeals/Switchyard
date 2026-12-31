// Disposable etcd voters. No system services, external listeners or installed
// binaries. SSH forwarding and the third host's lifecycle belong to the caller.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, openSync, closeSync, readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export const release = "v3.7.5";
export const releaseURL = "https://github.com/etcd-io/etcd/releases/download/" + release;
// GitHub release API asset digests, cross-checked against upstream SHA256SUMS.
export const sums = {
  SHA256SUMS: "8b0a7b01cb6d03b7a47ce1e001c011de91791465afe235546206e2e70a4cfbe3",
  "etcd-v3.7.5-windows-amd64.zip": "48c4cf4a13823cef7715c13de14e1709c555476c3eb5d47944fcb942ee926b4b",
  "etcd-v3.7.5-darwin-arm64.zip": "a081a6600666139ead6de9b0bc60e05781d59735f910e48c1bd447a4e530f7e1",
  "etcd-v3.7.5-linux-amd64.tar.gz": "c94423a71b2fd7ce4f291968ae7d7bc76194ee16b99d2d8a83001f25f64712b4",
};
// Pinned executable bytes extracted from those verified archives.
export const winSHA = "0ebdedb5b68294bb33d30dae946ae61413e8663fd87a74084401c6f334efe4a6";
export const macSHA = "88e170385050db4debdd2d96b6e6fe36ead403d9ca5a17873019d5f1d6c93516";
export const names = ["windows", "mac", "vps"];
export function url(name, client = false) {
  assert(names.includes(name));
  return "http://127.0.0.1:" + ((client ? 49711 : 49701) + names.indexOf(name));
}
export function argsFor(name, token) {
  assert(/^sy-ha-[a-f0-9]{8,32}$/.test(token), "Use an isolated trial token.");
  return ["--name=" + name, "--data-dir=./" + name + ".data",
    "--listen-client-urls=" + url(name, true), "--advertise-client-urls=" + url(name, true),
    "--listen-peer-urls=" + url(name), "--initial-advertise-peer-urls=" + url(name),
    "--initial-cluster=" + names.map(n => n + "=" + url(n)).join(","),
    "--initial-cluster-token=" + token, "--initial-cluster-state=new",
    "--heartbeat-interval=250", "--election-timeout=2500", "--log-level=warn",
    "--enable-grpc-gateway=true"];
}

function checked(file, expected) {
  const stat = lstatSync(file);
  assert(stat.isFile() && stat.nlink === 1 && stat.size < 100 * 1024 * 1024);
  const bytes = readFileSync(file);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), expected, "Mismatched release checksum");
  return bytes;
}
function windowsRoot(stage) {
  assert.equal(process.platform, "win32");
  const root = realpathSync(stage);
  assert.equal(root, resolve(stage));
  assert.equal(dirname(root), realpathSync(tmpdir()));
  assert(/^switchyard-raft-[a-f0-9]{32}$/.test(basename(root)));
  const manifest = checked(join(root, "SHA256SUMS"), sums.SHA256SUMS).toString().split(/\r?\n/);
  for (const [name, hash] of Object.entries(sums)) {
    if (name !== "SHA256SUMS") assert(manifest.includes(hash + "  " + name));
    if (name.includes("windows")) checked(join(root, name), hash);
  }
  checked(join(root, "etcd.exe"), winSHA);
  return root;
}

function free(address) {
  return new Promise((resolve, reject) => {
    const listener = createServer(socket => socket.destroy());
    listener.once("error", reject);
    listener.listen({ host: "127.0.0.1", port: Number(new URL(address).port), exclusive: true }, () => listener.close(resolve));
  });
}

// Supervise only the process this shell started. Losing the authenticated SSH
// session closes stdin and crashes the disposable voter, never a named service.
function macCommand(stage, token, resume) {
  assert(/^\/tmp\/switchyard-raft\.[A-Za-z0-9]{8}$/.test(stage));
  const script = [
    "set -eu", "umask 077", "test ! -L " + stage, "cd " + stage, "test ! -L etcd",
    'test "$(shasum -a 256 etcd | cut -d " " -f1)" = ' + macSHA,
    resume ? "test -d " + token + "/mac.data/member" : "mkdir " + token,
    "cd " + token,
    "/usr/bin/env -i PATH=/usr/bin:/bin ../etcd " + argsFor("mac", token).join(" ") + " </dev/null >>mac.log 2>&1 &",
    "p=$!", "stop() { kill -KILL \"$p\" 2>/dev/null || :; wait \"$p\" 2>/dev/null || :; }",
    "trap stop EXIT", "IFS= read -r finish || :",
  ].join("\n");
  return "/bin/sh -c '" + script + "'";
}

export function voters({ stage, mac, token, local }) {
  argsFor("windows", token);
  const home = windowsRoot(stage), run = join(home, token);
  if (!local) macCommand(mac, token, false);
  mkdirSync(run, 0o700); // No adoption of old data or reuse of another trial.
  const children = new Map(), launched = new Set();
  async function start(name) {
    assert(!children.has(name) && (local || name !== "vps"));
    const args = argsFor(name, token);
    const remote = !local && name === "mac";
    let child;
    if (remote) {
      child = spawn(join(process.env.SystemRoot, "System32", "OpenSSH", "ssh.exe"),
        ["-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ClearAllForwardings=yes",
          "-o", "ConnectTimeout=10", "macmini", macCommand(mac, token, launched.has(name))],
        { windowsHide: true, stdio: ["pipe", "ignore", "inherit"] });
      child.stdin.on("error", () => {});
    } else {
      await Promise.all([free(url(name)), free(url(name, true))]);
      const exe = join(home, "etcd.exe");
      checked(exe, winSHA);
      if (launched.has(name)) assert(lstatSync(join(run, name + ".data", "member")).isDirectory());
      const file = openSync(join(run, name + ".log"), "a", 0o600);
      try {
        child = spawn(exe, args, { cwd: run, windowsHide: true, stdio: ["ignore", file, file],
          env: { SystemRoot: process.env.SystemRoot } });
      } finally { closeSync(file); }
    }
    const closed = new Promise(resolve => {
      child.once("error", () => resolve(false));
      child.once("close", (code, signal) => resolve(remote ? code === 0 : signal === "SIGKILL"));
    });
    children.set(name, { child, closed, remote });
    launched.add(name);
  }
  async function stop(name) {
    const { child, closed, remote } = children.get(name);
    assert(child.exitCode === null && child.signalCode === null, "Voter exited before the requested stop");
    if (remote) child.stdin.end("stop\n");
    else assert(child.kill("SIGKILL"));
    const ok = await closed;
    children.delete(name);
    assert(ok, "Voter stop could not be confirmed");
  }
  async function close() {
    const results = await Promise.allSettled([...children.keys()].map(stop));
    if (results.some(r => r.status === "rejected")) throw Error("Check disposable voter logs in " + run);
  }
  return { start, stop, close, run };
}
