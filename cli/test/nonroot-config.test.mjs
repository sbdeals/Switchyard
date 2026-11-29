import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test, { mock } from "node:test";

import {
  assertHostConfigWritable,
  coerceConfigValue,
  containerPortBinding,
  configCommand,
  configPath,
  configPathFor,
  defaultConfig,
  doctorCommand,
  dockerPermissionHint,
  dokployBaseUrl,
  hostConfigPath,
  isUserConfig,
  loadConfig,
  probeDocker,
  saveConfig,
  statusCommand,
  upCommand,
} from "../dist/lib.js";

async function withUserConfig(fn) {
  const dir = fs.mkdtempSync(join(tmpdir(), "switchyard-nonroot-"));
  const original = { SWITCHYARD_CONFIG: process.env.SWITCHYARD_CONFIG, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  const uid = mock.method(process, "getuid", () => 1000);
  delete process.env.SWITCHYARD_CONFIG;
  process.env.XDG_CONFIG_HOME = dir;
  try {
    await fn(join(dir, "switchyard", "config.json"));
  } finally {
    uid.mock.restore();
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function mockDocker(resultFor) {
  const calls = [];
  const stub = mock.method(childProcess, "spawn", (command, args) => {
    calls.push([command, args]);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    queueMicrotask(() => {
      const result = resultFor(command, args);
      child.stdout.end(result.stdout ?? "");
      child.stderr.end(result.stderr ?? "");
      child.emit("close", result.code ?? 0);
    });
    return child;
  });
  syncBuiltinESMExports();
  return { calls, restore() { stub.mock.restore(); syncBuiltinESMExports(); } };
}

test("Linux clients use XDG config; root and host lifecycle keep /etc; explicit overrides win", () => {
  assert.equal(configPathFor("linux", 0, "/home/tester", {}), "/etc/switchyard/config.json");
  assert.equal(configPathFor("linux", 1000, "/home/tester", {}), "/home/tester/.config/switchyard/config.json");
  assert.equal(configPathFor("linux", 1000, "/home/tester", { XDG_CONFIG_HOME: "/tmp/xdg" }), "/tmp/xdg/switchyard/config.json");
  assert.equal(configPathFor("linux", 1000, "/home/tester", { XDG_CONFIG_HOME: "relative" }), "/home/tester/.config/switchyard/config.json");
  for (const uid of [0, 1000]) {
    assert.equal(configPathFor("linux", uid, "/home/tester", { SWITCHYARD_CONFIG: "/tmp/explicit.json" }), "/tmp/explicit.json");
  }
  assert.equal(configPathFor("darwin", 501, "/Users/tester", {}), "/Users/tester/Library/Application Support/switchyard/config.json");
});

test("non-root config loads only user data and remains owner-only", { skip: process.platform !== "linux" }, async () => {
  await withUserConfig(async (file) => {
    assert.equal(configPath(), file);
    assert.equal(hostConfigPath(), "/etc/switchyard/config.json");
    const originalRead = fs.readFileSync;
    const reads = [];
    const read = mock.method(fs, "readFileSync", (path, ...args) => {
      reads.push(path);
      assert.equal(path, file, "must never try to copy or read the root config");
      return originalRead(path, ...args);
    });
    syncBuiltinESMExports();
    try {
      assert.equal(loadConfig().existed, false);
      const config = { ...defaultConfig(), dokployUrl: "https://dokploy.example.test", adminEmail: "client@example.test", adminPassword: "user-provided-password" };
      saveConfig(config);
      assert.deepEqual(loadConfig().config, config);
      assert.deepEqual(reads, [file, file]);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(fs.statSync(dirname(file)).mode & 0o777, 0o700);
    } finally {
      read.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

test("config permission errors are actionable instead of invalid JSON or missing config", () => {
  const read = mock.method(fs, "readFileSync", () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); });
  syncBuiltinESMExports();
  try {
    assert.throws(() => loadConfig("/etc/switchyard/config.json"), /Cannot read.*EACCES[\s\S]*Run with sudo: needs to read \/etc\/switchyard/);
    assert.throws(() => loadConfig("/tmp/user-config.json"), (error) => {
      assert.match(error.message, /Check the file permissions/);
      assert.doesNotMatch(error.message, /not valid JSON|sudo/);
      return true;
    });
  } finally {
    read.mock.restore();
    syncBuiltinESMExports();
  }
});

test("non-root up names the required host write before reading secrets or invoking Docker", { skip: process.platform !== "linux" }, async () => {
  await withUserConfig(async () => {
    assert.throws(() => assertHostConfigWritable(hostConfigPath()), /Run with sudo: needs to write \/etc\/switchyard/);
    const docker = mockDocker(() => { throw new Error("up must fail before Docker"); });
    try {
      await assert.rejects(upCommand({ headless: true }), /Run with sudo: needs to write \/etc\/switchyard/);
      assert.equal(docker.calls.length, 0);
    } finally { docker.restore(); }
  });
});

test("saving per-user client credentials never recreates the host container", { skip: process.platform !== "linux" }, async () => {
  await withUserConfig(async (file) => {
    const docker = mockDocker(() => { throw new Error("client config must not invoke Docker"); });
    try {
      await configCommand("set", "adminEmail", "client@example.test", {});
      assert.equal(loadConfig().config.adminEmail, "client@example.test");
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(docker.calls.length, 0);
    } finally { docker.restore(); }
  });
});

test("an explicit host-config override keeps the existing container update behavior", { skip: process.platform !== "linux" }, async () => {
  await withUserConfig(async (file) => {
    const override = join(dirname(dirname(file)), "host-config.json");
    process.env.SWITCHYARD_CONFIG = override;
    assert.equal(isUserConfig(override), false);
    const docker = mockDocker((_command, args) => ({ code: args[0] === "version" ? 0 : 1 }));
    try {
      await configCommand("set", "dashboardPort", "3901", {});
      assert.equal(loadConfig().config.dashboardPort, 3901);
      assert.equal(docker.calls.length, 2, "the explicit host config still probes the local container for restart");
    } finally { docker.restore(); }
  });
});

test("remote client config never changes local containers even at an explicit host-config path", { skip: process.platform !== "linux" }, async () => {
  await withUserConfig(async (file) => {
    const override = join(dirname(dirname(file)), "remote-config.json");
    process.env.SWITCHYARD_CONFIG = override;
    saveConfig({ ...defaultConfig(), dokployUrl: "https://dokploy.example.test" });
    const docker = mockDocker(() => { throw new Error("remote credentials must not update local containers"); });
    try {
      await configCommand("set", "adminEmail", "remote@example.test", {});
      assert.equal(loadConfig().config.adminEmail, "remote@example.test");
      assert.equal(docker.calls.length, 0);
    } finally { docker.restore(); }
  });
});

test("Dokploy client URL validation preserves localhost fallback and redacts invalid credentials", () => {
  assert.equal(dokployBaseUrl(defaultConfig()), "http://localhost:3000");
  assert.equal(coerceConfigValue("dokployUrl", "https://dokploy.example.test/"), "https://dokploy.example.test");
  assert.equal(dokployBaseUrl({ ...defaultConfig(), dokployUrl: "https://dokploy.example.test/" }), "https://dokploy.example.test");
  for (const value of ["ftp://example.test", "https://user:secret@example.test", "https://example.test?token=secret", "https://example.test#secret", "not-a-url"]) {
    assert.throws(() => coerceConfigValue("dokployUrl", value), (error) => {
      assert.match(error.message, /HTTP\(S\) URL/);
      assert.doesNotMatch(error.message, /secret/);
      return true;
    });
  }
});

test("Docker socket access errors recommend group membership without misdiagnosing a stopped daemon", { skip: process.platform !== "linux" }, async () => {
  const error = "permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock";
  assert.match(dockerPermissionHint(error), /sudo usermod -aG docker \$USER, then log in again/);
  assert.equal(dockerPermissionHint("Cannot connect to the Docker daemon. Is the docker daemon running?"), undefined);
  const docker = mockDocker(() => ({ code: 1, stderr: error }));
  try {
    const probe = await probeDocker();
    assert.equal(probe.availability, "no-daemon");
    assert.match(probe.hint, /Docker socket access denied/);
  } finally { docker.restore(); }
});

test("non-root status uses Docker directly and discovers custom host ports without root config", { skip: process.platform !== "linux" }, async () => {
  await withUserConfig(async () => {
    const logs = [];
    const output = mock.method(console, "log", (line) => logs.push(line));
    const docker = mockDocker((command, args) => {
      assert.equal(command, "docker");
      if (args[0] === "service" && args[1] === "inspect") return { stdout: JSON.stringify([{ TargetPort: 3000, PublishedPort: 3800 }]) };
      if (args[0] === "container" && args[1] === "inspect") return { stdout: JSON.stringify({ "3001/tcp": [{ HostIp: "0.0.0.0", HostPort: "3801" }] }) };
      return { stdout: args[0] === "version" ? "27.0.0" : "NAME\tSTATUS\nservice\trunning\n" };
    });
    try {
      await statusCommand();
      assert.equal(docker.calls.length, 5);
      assert.match(logs.join("\n"), /Dokploy services/);
      assert.match(logs.join("\n"), /http:\/\/localhost:3800/);
      assert.match(logs.join("\n"), /http:\/\/127.0.0.1:3801.*exposed on all interfaces/);
      assert.ok(docker.calls.every(([, args]) => !args.some((arg) => arg.includes(".Config.Env"))), "never inspect host credentials");
    } finally { docker.restore(); output.mock.restore(); }
  });
});

test("published dashboard port parsing tolerates absent and malformed Docker metadata", async () => {
  for (const value of ["invalid JSON", "null", "[]", '{"3001/tcp":null}', '{"3001/tcp":[{"HostPort":"0"},{"HostPort":"65536"}]}']) {
    const docker = mockDocker(() => ({ stdout: value }));
    try { assert.equal(await containerPortBinding("switchyard", 3001), undefined); }
    finally { docker.restore(); }
  }
});

test("doctor checks the actual published dashboard port without needing the root config", { skip: process.platform !== "linux" }, async () => {
  await withUserConfig(async () => {
    const requests = [];
    const fetch = mock.method(globalThis, "fetch", async (url) => {
      requests.push(String(url));
      return new Response("OK");
    });
    const logs = [];
    const output = mock.method(console, "log", (line) => logs.push(line));
    const docker = mockDocker((command, args) => {
      if (command === "claude") return { code: 127 };
      assert.equal(command, "docker");
      if (args[0] === "version") return { stdout: "27.0.0" };
      if (args[0] === "info") return { stdout: "active" };
      if (args[0] === "service" && args.includes("--format")) return { stdout: JSON.stringify([{ TargetPort: 3000, PublishedPort: 3800 }]) };
      if (args[0] === "inspect") return { stdout: "running" };
      if (args[0] === "container" && args.includes("--format")) return { stdout: JSON.stringify({ "3001/tcp": [{ HostIp: "127.0.0.1", HostPort: "3801" }] }) };
      return { stdout: "" };
    });
    try {
      await doctorCommand();
      assert.deepEqual(requests, ["http://localhost:3800", "http://127.0.0.1:3801/api/health"]);
      assert.match(logs.join("\n"), /healthy on :3801/);
      assert.doesNotMatch(logs.join("\n"), /created on first/);
      assert.ok(docker.calls.every(([, args]) => !args.some((arg) => arg.includes(".Config.Env"))));
    } finally { docker.restore(); output.mock.restore(); fetch.mock.restore(); }
  });
});

test("client status authenticates against configured Dokploy URL without local Docker", { skip: process.platform !== "linux" }, async () => {
  await withUserConfig(async () => {
    saveConfig({ ...defaultConfig(), dokployUrl: "https://dokploy.example.test", adminEmail: "client@example.test", adminPassword: "user-provided-password" });
    const fetches = [];
    const fetch = mock.method(globalThis, "fetch", async (url) => {
      fetches.push(String(url));
      if (String(url).endsWith("/api/auth/sign-in/email")) return new Response("{}", { headers: { "set-cookie": "session=test-cookie; Max-Age=3600; Path=/; HttpOnly" } });
      if (String(url).endsWith("/api/project.all")) return Response.json([]);
      return new Response("OK");
    });
    const output = mock.method(console, "log", () => {});
    const docker = mockDocker(() => { throw new Error("remote client status must not invoke Docker"); });
    try {
      await statusCommand();
      assert.equal(docker.calls.length, 0);
      assert.ok(fetches.includes("https://dokploy.example.test/api/project.all"));
      assert.ok(fetches.every((url) => url.startsWith("https://dokploy.example.test")));
    } finally { docker.restore(); output.mock.restore(); fetch.mock.restore(); }
  });
});
