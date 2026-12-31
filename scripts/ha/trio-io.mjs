// Windows operator transport for an isolated trial. Never read a private
// key into Node, copy it to another host or use a forwarded SSH agent.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { common, linuxSSH, openSSH, quote, sockets, validateProfile } from "./raft-mesh.mjs";

const forward = (flag, port) => [flag, "127.0.0.1:" + port + ":127.0.0.1:" + port];
const noForward = ["-o", "ClearAllForwardings=yes"];
const macBin = "/Applications/Docker.app/Contents/Resources/bin/docker";
const run = (exe, args, input = "", quiet = false) => {
  const result = spawnSync(exe, args, { encoding: "utf8", input, windowsHide: true, timeout: 180000 });
  if (result.status === 0) return result.stdout.trim();
  if (quiet) return null;
  // A failed psql invocation can echo its input. Never include that in logs.
  const message = input ? "" : result.stderr?.replace(/[a-f0-9]{64}/gi, "[digest]").slice(-350);
  throw new Error(exe + " failed (" + result.status + "). " + (message || ""));
};

export function forwardPlan(profile, marker) {
  validateProfile(profile, false);
  assert.match(marker, /^ready-[a-f0-9]{12}$/);
  const { linux, macAlias } = profile;
  const address = linux.user + "@" + linux.host;
  const hold = (os, port) => "/bin/sh -c " + quote(["set -eu", ...sockets(os, [port], true),
    "echo " + marker, "IFS= read -r finish || :"].join("\n"));
  const link = (client, port) => [...linuxSSH(profile[client], linux), ...forward("-R", port),
    address, hold("linux", port)];
  return [
    { id: "windows-mac", args: [...common, ...forward("-R", 49801), ...forward("-L", 49802),
      ...forward("-L", 49812), macAlias, hold("mac", 49801)] },
    { id: "windows-linux", args: link("windows", 49801) },
    { id: "mac-linux", args: [...common, ...noForward, macAlias,
      "exec /usr/bin/ssh " + link("mac", 49802).map(quote).join(" ")] },
  ];
}

export function trialIO(profile, id) {
  assert.equal(process.platform, "win32");
  assert.match(id, /^[a-f0-9]{12}$/);
  const marker = "ready-" + id;
  const links = forwardPlan(profile, marker);
  const { linux, macAlias } = profile;
  const ssh = join(process.env.SystemRoot, "System32", "OpenSSH", "ssh.exe");
  const sshMac = (cmd, input, quiet) => run(ssh, [...common, ...noForward, macAlias, cmd], input, quiet);
  const sshLinux = (cmd, input, quiet) => run(ssh, [...linuxSSH(profile.windows, linux), ...noForward,
    linux.user + "@" + linux.host, cmd], input, quiet);
  const tunnels = [], files = new Map();
  function docker(host, args, input, quiet) {
    const parts = ["--context", host === "linux" ? "default" : "desktop-linux", ...args.map(String)];
    if (host === "windows") return run("docker.exe", parts, input, quiet);
    assert(["mac", "linux"].includes(host));
    const remote = host === "mac" ? sshMac : sshLinux;
    const bin = host === "mac" ? macBin : "docker";
    return remote("exec " + [bin, ...parts].map(quote).join(" "), input, quiet);
  }
  function secret(host, runId, uri) {
    assert.equal(id, runId);
    if (files.has(host)) {
      if (files.get(host).uri !== uri) throw new Error("Trial credentials changed.");
      return files.get(host).file;
    }
    let file;
    if (host === "mac") {
      file = sshMac('set -eu; umask 077; d=$(mktemp -d "$HOME/.switchyard/trio-' + id +
        '.XXXXXXXX"); cat > "$d/uri"; echo "$d/uri"', uri);
      assert(file.endsWith("/uri") && file.includes("/.switchyard/trio-" + id + "."));
    } else {
      assert.equal(host, "windows");
      // The profile must point at a key in a private, user-only directory.
      file = join(dirname(profile.windows.key), "trio-" + id, "uri");
      mkdirSync(dirname(file), { mode: 0o700 });
      writeFileSync(file, uri, { mode: 0o600, flag: "wx" });
    }
    files.set(host, { file, uri });
    return file;
  }
  async function open(link) {
    const tunnel = openSSH(link, marker);
    tunnels.push(tunnel);
    await tunnel.ready;
  }
  async function connect() {
    const endpoint = host => docker(host, ["context", "inspect", host === "linux" ? "default" : "desktop-linux",
      "--format", "{{.Endpoints.docker.Host}}"]);
    assert.equal(endpoint("windows"), "npipe:////./pipe/dockerDesktopLinuxEngine");
    assert.equal(endpoint("mac"), "unix://" + sshMac('printf "%s" "$HOME"') + "/.docker/run/docker.sock");
    assert.equal(endpoint("linux"), "unix:///var/run/docker.sock");
    for (const link of links) await open(link);
  }
  async function withoutLinux(work) {
    assert.equal(tunnels.length, 3);
    // Disconnect just these two private WAL forwards. Keep the desktop
    // link and the administrative path for cleanup intact.
    while (tunnels.length > 1) await tunnels.pop().close();
    try { return await work(); }
    finally { for (const link of links.slice(1)) await open(link); }
  }
  async function close() {
    const errors = [];
    for (const tunnel of tunnels.reverse()) {
      try { await tunnel.close(); } catch (error) { errors.push(error); }
    }
    for (const [host, { file, uri }] of files) {
      try {
        if (host === "mac") {
          sshMac("set -eu; cd " + quote(file.slice(0, -4)) +
            '; test ! -L uri; cmp - uri; rm -- uri; rmdir "$PWD"', uri);
        } else {
          if (readFileSync(file, "utf8") !== uri) throw new Error("Trial file changed.");
          rmSync(file);
          // Only remove the now empty private trial directory.
          rmdirSync(dirname(file));
        }
      } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "Trial transport cleanup failed.");
  }
  return { docker, sshMac, secret, connect, withoutLinux, close };
}
