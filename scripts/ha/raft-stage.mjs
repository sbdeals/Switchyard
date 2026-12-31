// Download into fresh, disposable directories only. No services are started.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { macSHA, release, releaseURL, sums, winSHA } from "./raft-voters.mjs";

function windows() {
  assert.equal(process.platform, "win32");
  assert.equal(process.arch, "x64");
  const root = join(realpathSync(tmpdir()), "switchyard-raft-" + randomUUID().replaceAll("-", ""));
  mkdirSync(root, 0o700);
  const system = join(process.env.SystemRoot, "System32");
  const options = { cwd: root, windowsHide: true, timeout: 120000 };
  const sha = name => createHash("sha256").update(readFileSync(join(root, name))).digest("hex");
  const asset = "etcd-" + release + "-windows-amd64";
  for (const file of ["SHA256SUMS", asset + ".zip"]) {
    execFileSync(join(system, "curl.exe"), ["--disable", "--fail", "--silent", "--show-error",
      "--location", "--proto", "=https", "--proto-redir", "=https", "--max-time", "90",
      "--output", file, releaseURL + "/" + file], options);
    assert.equal(sha(file), sums[file]);
  }
  const manifest = readFileSync(join(root, "SHA256SUMS"), "utf8");
  assert(manifest.split(/\r?\n/).includes(sums[asset + ".zip"] + "  " + asset + ".zip"));
  execFileSync(join(system, "tar.exe"), ["-xf", asset + ".zip", "--strip-components=1", asset + "/etcd.exe"], options);
  assert.equal(sha("etcd.exe"), winSHA);
  return root;
}

// Print a self-contained script for the authorized operator. Nothing here
// contacts a remote host or configures SSH or cloud credentials.
export function stageScript(os) {
  assert(["mac", "linux"].includes(os));
  const mac = os === "mac";
  const base = "etcd-" + release + "-" + (mac ? "darwin-arm64" : "linux-amd64");
  const archive = base + (mac ? ".zip" : ".tar.gz");
  const sha = mac ? "shasum -a 256" : "sha256sum";
  const download = file => 'curl --disable -fsSL --proto "=https" --proto-redir "=https" --max-time 90 -o ' + file + " " + releaseURL + "/" + file;
  const verify = (name, hash) => 'echo "' + hash + "  " + name + '" | ' + sha + " -c - >&2";
  return [
    "set -eu", "umask 077",
    'test "$(uname -s)/$(uname -m)" = ' + (mac ? "Darwin/arm64" : "Linux/x86_64"),
    "stage=$(mktemp -d /tmp/switchyard-raft.XXXXXXXX)", 'cd "$stage"',
    download("SHA256SUMS"), verify("SHA256SUMS", sums.SHA256SUMS), download(archive),
    'grep -Fx "' + sums[archive] + "  " + archive + '" SHA256SUMS >/dev/null',
    verify(archive, sums[archive]),
    ...(mac ? ["unzip -jq " + archive + " " + base + "/etcd", verify("etcd", macSHA)]
      : ["tar -xzf " + archive + " --strip-components=1 " + base + "/etcd"]),
    "./etcd --version >&2", 'echo "$stage"',
  ].join("\n");
}

if (import.meta.main) {
  const [platform, ...extra] = process.argv.slice(2);
  assert(extra.length === 0 && ["windows", "mac", "linux"].includes(platform), "Specify windows, mac or linux");
  console.log(platform === "windows" ? windows() : stageScript(platform));
}
