import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertSafeVmName, availablePort, cleanupRegistry, makeRunId, parseArgs, root, targets } from "./lib.mjs";
import { createReport, renderMarkdown, writeReports } from "./report.mjs";
import { cursorCloud } from "./targets/cursor-cloud.mjs";
import { deleteVm, gcp } from "./targets/gcp.mjs";
import { windowsDocker } from "./targets/windows-docker.mjs";

const runId = "sy-matrix-0123456789abcdef";
const vmName = "switchyard-e2e-tmp-0123456789abcdef";
const options = (target, extra = []) => ({
  ...parseArgs(["--target", target, "--branch", "topic/test", ...extra]), runId,
});
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const json = obj => ok(JSON.stringify(obj));
const failure = { code: 1, stdout: "", stderr: "SECRET-DIAGNOSTIC" };
const noWait = async () => {};
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), "sy-matrix-test-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}
function cli(...args) {
  return spawnSync(process.execPath, ["scripts/test-matrix/run.mjs", ...args], {
    cwd: root, stdio: "ignore", timeout: 15_000,
  });
}

test("argument defaults, overrides, run identifiers and invalid input", () => {
  const defaults = parseArgs(["--target", "all"]);
  assert.deepEqual(defaults, {
    target: "all", branch: undefined, port: 0, dryRun: false, keepArtifacts: false,
    outDir: "test-matrix-artifacts", json: undefined, markdown: undefined,
    project: "switchyard-dev", zone: "us-east1-b", sshKey: "~/.ssh/switchyard_gcp",
    sshUser: "switchyard-box", machineType: "e2-standard-2", provisioningModel: "SPOT",
  });
  const changes = parseArgs(["--target=gcp", "--project", "test-project", "--zone", "us-east1-c",
    "--ssh-user", "tester", "--ssh-key", "test key", "--machine-type", "e2-small",
    "--branch", "codex/topic-1", "--port", "4400", "--dry-run", "--keep-artifacts",
    "--out-dir", "artifacts", "--json", "out.json", "--markdown", "out.md"]);
  assert.deepEqual(changes, {
    target: "gcp", branch: "codex/topic-1", port: 4400, dryRun: true, keepArtifacts: true,
    outDir: "artifacts", json: "out.json", markdown: "out.md", project: "test-project",
    zone: "us-east1-c", sshKey: "test key", sshUser: "tester", machineType: "e2-small", provisioningModel: "SPOT",
  });
  assert.match(makeRunId(), /^sy-matrix-[a-f0-9]{16}$/);
  assert.notEqual(makeRunId(), makeRunId());
  for (const args of [[], ["--target", "prod"], ["--target", "gcp", "--target", "all"]]) {
    assert.throws(() => parseArgs(args));
  }
  for (const args of [["--port", "0"], ["--port", "65536"], ["--port", "12.5"],
    ["--branch", "main;echo"], ["--branch=-c"], ["--ssh-user", "user@host"],
    ["--zone", "us|whoami"], ["--vm-name", "prod"], ["--unknown"]]) {
    assert.throws(() => parseArgs(["--target", "all", ...args]));
  }
  const invalid = cli("--target", "unknown");
  assert.equal(invalid.status, 2);
  assert.ifError(invalid.error);
});

test("port selection binds loopback exclusively, closes the listener and refuses occupied ports", async () => {
  let closed = false;
  const listener = () => Object.assign(new EventEmitter(), {
    listen({ host, exclusive, port }, ready) {
      assert.equal(host, "127.0.0.1");
      assert.equal(exclusive, true);
      if (port) this.emit("error", new Error("EADDRINUSE"));
      else ready();
    },
    address: () => ({ port: 51423 }),
    close(done) { closed = true; done(); },
  });
  assert.equal(await availablePort(0, listener), 51423);
  assert.equal(closed, true);
  await assert.rejects(availablePort(51423, listener), /EADDRINUSE/);
});

test("dry-run plans for all targets have no external effects", async () => {
  for (const [target, runner, expected] of [
    ["windows-docker", windowsDocker, /127\.0\.0\.1:4321/],
    ["cursor-cloud", cursorCloud, /overlay/],
    ["gcp", gcp, /SPOT.*Ubuntu 24\.04/],
  ]) {
    const result = await runner(options(target, ["--dry-run", "--port=4321"]), {
      run: assert.fail, port: assert.fail, fetch: assert.fail,
    });
    assert.equal(result.status, "SKIPPED");
    assert.equal(result.teardownVerified, null);
    assert.match(JSON.stringify(result.checks), expected);
    assert.ok(result.checks.every(c => c.status === "SKIPPED"));
  }
});

test("GCP creation and deletion reject protected, malformed and non-ephemeral names", async () => {
  assert.equal(assertSafeVmName(vmName), vmName);
  let calls = 0;
  for (const name of ["switchyard-dev-1", "prod", "prod-primary", "live-server", "other",
    "tmp-switchyard-e2e-tmp-x", "switchyard-e2e-tmp-", "switchyard-e2e-tmp-caseX",
    vmName + "/x", vmName + ";rm", vmName + "\n", vmName + "_", vmName.repeat(3), null]) {
    assert.throws(() => assertSafeVmName(name), /Refusing/);
    await assert.rejects(deleteVm(async () => calls++, options("gcp"), name), /Refusing/);
  }
  assert.equal(calls, 0);
});

test("missing gcloud is BLOCKED without provisioning or exposing a stack trace", async () => {
  const calls = [];
  const result = await gcp(options("gcp"), { run(file, args) {
    calls.push([file, ...args]);
    throw new Error("spawn gcloud ENOENT");
  } });
  assert.deepEqual(calls, [["gcloud", "--version"]]);
  assert.equal(result.status, "BLOCKED");
  assert.match(result.remediation, /gcloud init/);
  assert.doesNotMatch(JSON.stringify(result), /ENOENT/);
  assert.equal(result.teardownVerified, null);
});

const account = "ABCDEF-123456-ABCDEF";
const remote = ["setup", "checkout", "docker", "cli-typecheck", "cli-test", "dashboard-build",
  "dashboard-run", "health", "login", "cleanup"].map(name => `SY_CHECK\tPASS\t${name}\n`).join("");

async function cloudFixture(t, scenario = {}) {
  const key = join(await temp(t), "test key");
  if (!scenario.missingKey) {
    await writeFile(key, "fixture-private-key");
    await writeFile(key + ".pub", "ssh-ed25519 Zml4dHVyZQ== comment");
  }
  const args = options("gcp", ["--ssh-key", key, "--keep-artifacts"]);
  const calls = [];
  let created = false;
  const deps = {
    wait: noWait, env: { SWITCHYARD_FREE_TRIAL_ACCOUNT: scenario.account ?? account },
    async run(file, argv, opts = {}) {
      const action = argv.slice(0, 3).join(" ");
      calls.push({ file, argv, opts, action });
      if (file === "ssh") {
        if (argv[0] === "-V") return ok();
        if (argv.at(-1) === "true") return scenario.noSsh ? failure : ok();
        return scenario.smoke ?? ok(remote);
      }
      if (file !== "gcloud") throw new Error("Unexpected command");
      if (argv[0] === "--version") return ok();
      if (argv[0] === "auth") return json(scenario.noAuth ? [] : [{ account: "test", status: "ACTIVE" }]);
      if (argv[0] === "projects") return json({ projectId: args.project, lifecycleState: "ACTIVE" });
      if (argv[0] === "billing") return json({ billingEnabled: true, billingAccountName: "billingAccounts/" + account });
      if (action === "compute instances create") {
        created = true;
        scenario.creating?.();
        if (scenario.partialCreate) return failure;
        return json([{ id: "42", name: vmName, networkInterfaces: [{ accessConfigs: [{ natIP: "192.0.2.2" }] }] }]);
      }
      if (action === "compute instances describe") {
        if (scenario.describeError) throw new Error("Read failed");
        return json({ name: vmName, id: scenario.replaced ? "43" : "42",
          labels: { "switchyard-test-matrix": scenario.foreign ? "another-run" : runId } });
      }
      if (action === "compute instances delete") {
        if (scenario.deleteError) throw new Error("transport failure");
        return ok();
      }
      if (action === "compute instances list") {
        if (created && scenario.listResult) return scenario.listResult;
        if (scenario.collision) return json([{ name: vmName }]);
        return json([{ name: "switchyard-dev-1" }]);
      }
      throw new Error("Unknown command");
    },
  };
  return { args, deps, calls };
}

function verifyDeletion(calls) {
  const deletion = calls.findIndex(c => c.action === "compute instances delete");
  assert.ok(deletion > calls.findIndex(c => c.action === "compute instances create"));
  assert.deepEqual(calls[deletion].argv, ["compute", "instances", "delete", vmName,
    "--project", "switchyard-dev", "--zone", "us-east1-b", "--quiet"]);
  assert.deepEqual(calls[deletion + 1].argv, ["compute", "instances", "list", "--project", "switchyard-dev", "--format=json"]);
  assert.equal(calls.filter(c => c.action === "compute instances delete").length, 1);
}

test("GCP requires active auth, keys, matched Free Trial account and an unused name", async t => {
  for (const scenario of [{ noAuth: true }, { missingKey: true }, { account: "" },
    { account: "000000-000000-000000" }, { collision: true }]) {
    const { args, deps, calls } = await cloudFixture(t, scenario);
    const result = await gcp(args, deps);
    assert.equal(result.status, "BLOCKED");
    assert.equal(result.teardownVerified, null);
    assert.ok(!calls.some(c => /instances (create|delete)/.test(c.action)));
  }
});

test("GCP creates a bounded Spot VM, streams the script and deletes even with --keep-artifacts", async t => {
  const { args, deps, calls } = await cloudFixture(t);
  const result = await gcp(args, deps);
  assert.equal(result.status, "PASS");
  const create = calls.find(c => c.action === "compute instances create");
  assert.equal(create.argv[3], vmName);
  for (const flag of ["--provisioning-model=SPOT", "--instance-termination-action=DELETE", "--max-run-duration=45m",
    "--image-family=ubuntu-2404-lts-amd64", "--boot-disk-size=30GB", "--no-service-account", "--metadata-from-file=ssh-keys=-"]) {
    assert.ok(create.argv.includes(flag));
  }
  assert.match(create.opts.input, /^switchyard-box:ssh-ed25519 Zml4dHVyZQ== /);
  const ssh = calls.find(c => c.file === "ssh" && c.argv.includes("bash"));
  assert.deepEqual(ssh.argv.slice(-5), ["bash", "-s", "--", args.branch, runId]);
  assert.match(ssh.opts.input, /set -euo pipefail/);
  assert.ok(result.checks.some(c => c.name === "Remote login" && c.status === "PASS"));
  assert.doesNotMatch(JSON.stringify(result), /Zml4dHVyZQ|fixture-private-key|ABCDEF/);
  assert.equal(result.teardownVerified, true);
  verifyDeletion(calls);
});

test("GCP verifies deletion after SSH, smoke, protocol and partial provisioning failures", async t => {
  for (const scenario of [{ noSsh: true }, { smoke: failure }, { smoke: ok("missing checks") },
    { smoke: ok(remote.replace("PASS\tlogin", "FAIL\tlogin")) }, { partialCreate: true },
    { smoke: failure, describeError: true }]) {
    const { args, deps, calls } = await cloudFixture(t, scenario);
    const result = await gcp(args, deps);
    assert.equal(result.status, "FAIL");
    assert.equal(result.teardownVerified, true);
    assert.doesNotMatch(JSON.stringify(result), /SECRET-DIAGNOSTIC/);
    verifyDeletion(calls);
  }
});

test("GCP fails closed if deletion cannot be verified, even if smoke passed", async t => {
  for (const listResult of [json([{ name: vmName }]), failure, ok("invalid"), json({}),
    { ...json([]), stderr: "WARNING: incomplete list" }]) {
    const { args, deps, calls } = await cloudFixture(t, { listResult, deleteError: true });
    const result = await gcp(args, deps);
    assert.equal(result.status, "FAIL");
    assert.equal(result.teardownVerified, false);
    assert.match(result.remediation, /gcloud compute instances delete switchyard-e2e-tmp-/);
    verifyDeletion(calls);
  }
});

test("a replacement VM or another run's VM is never deleted", async t => {
  for (const scenario of [{ replaced: true }, { partialCreate: true, foreign: true }]) {
    const { args, deps, calls } = await cloudFixture(t, scenario);
    const result = await gcp(args, deps);
    assert.equal(result.status, "FAIL");
    assert.equal(result.teardownVerified, false);
    assert.match(JSON.stringify(result), /Refusing to delete another VM/);
    assert.ok(!calls.some(c => c.action === "compute instances delete"));
  }
});

test("SIGINT and SIGTERM while creating a VM defer teardown until create settles", async t => {
  for (const signal of ["SIGINT", "SIGTERM"]) {
    const events = new EventEmitter();
    const registry = cleanupRegistry(events);
    const { args, deps, calls } = await cloudFixture(t, {
      creating() { events.emit(signal, signal); events.emit(signal, signal); },
    });
    const result = await gcp(args, { ...deps, registry });
    registry.dispose();
    assert.equal(events.listenerCount(signal), 0);
    assert.equal(result.status, "FAIL");
    assert.equal(result.teardownVerified, true);
    assert.ok(!calls.some(c => c.file === "ssh" && c.argv.includes("true")));
    verifyDeletion(calls);
  }
});

function dockerFixture(scenario = {}) {
  const calls = [], requests = [];
  const containerId = "a".repeat(64);
  const networkId = "b".repeat(25);
  let image = !!scenario.collision, network = false, container = false, password;
  const deps = {
    platform: "linux", wait: noWait, env: {}, port: async port => port || 41111,
    async run(file, argv) {
      calls.push([file, ...argv]);
      if (file === "git") return ok("f".repeat(40));
      if (file === "bash") return ok("ok docker daemon is running");
      if (file === "test") return argv.at(-1).endsWith("/ip_vs") || scenario.noKvm ? failure : ok();
      if (file !== "docker") throw new Error("Unexpected tool");
      const [action, sub] = argv;
      if (action === "context") return ok(scenario.endpoint ?? "unix:///var/run/docker.sock");
      if (action === "info" && argv.at(-1).includes(".Swarm")) {
        return json({ LocalNodeState: "active", ControlAvailable: !scenario.worker });
      }
      if (action === "info") return ok(scenario.engine ?? "linux");
      if (action === "ps") return ok(container ? containerId : "");
      if (action === "network") {
        if (sub === "ls") return ok(network ? networkId : "");
        if (sub === "create") network = true;
        if (sub === "rm" && argv.at(-1) === networkId) network = false;
        return ok();
      }
      if (action === "build") {
        image = true;
        return scenario.failedBuild ? failure : ok();
      }
      if (action === "image") {
        if (sub === "ls") return ok(image ? "c".repeat(12) : "");
        if (sub === "rm") image = false;
        return ok();
      }
      if (action === "run" && sub === "--detach") {
        container = true;
        password = argv.find(v => v.startsWith("DOKPLOY_PASSWORD=")).split("=")[1];
        scenario.starting?.();
        return scenario.failedStart ? failure : ok(containerId);
      }
      if (action === "run") return scenario.failedPeer && argv.includes("--network") ? failure : ok();
      if (action === "rm" && argv.at(-1) === containerId) {
        if (!scenario.stuck) container = false;
        return ok();
      }
      throw new Error("Unexpected Docker command");
    },
    async fetch(url, init) {
      requests.push({ url, init });
      if (scenario.poll && requests.length === 1) throw new Error("Not ready");
      if (url.endsWith("/api/health")) {
        return Response.json({ ok: true, version: scenario.wrongServer ? "other" : runId });
      }
      return new Response(scenario.leak ? password : "Sign in to Switchyard", {
        status: scenario.httpFailure ? 500 : 200,
        headers: scenario.leakHeader ? { "X-Test": password } : {},
      });
    },
  };
  return { calls, requests, deps, containerId, networkId };
}

test("Docker Desktop scopes names, labels, image, test variables, loopback probes and CLI checks", async () => {
  const { deps, calls, requests, containerId } = dockerFixture({ poll: true });
  const result = await windowsDocker(options("windows-docker", ["--port", "12345"]), deps);
  assert.equal(result.status, "PASS");
  assert.equal(result.port, 12345);
  assert.equal(result.teardownVerified, true);
  const docker = calls.filter(([file]) => file === "docker");
  const build = docker.find(c => c[1] === "build");
  assert.ok(build.includes("switchyard-matrix-test:" + runId));
  assert.ok(build.includes("dashboard/"));
  const start = docker.find(c => c.includes("--detach"));
  assert.ok(start.includes("--pull=never"));
  assert.ok(start.includes("127.0.0.1:12345:3001"));
  assert.ok(start.includes("DOKPLOY_URL=http://127.0.0.1:1"));
  assert.ok(start.includes("DOKPLOY_EMAIL=" + runId + "@example.invalid"));
  assert.ok(!start.some(v => v.includes("docker.sock")));
  assert.ok(docker.some(c => c[1] === "run" && c.at(-1).includes("npm run typecheck")));
  for (const c of docker.filter(c => ["build", "run"].includes(c[1]))) {
    assert.ok(c.includes("switchyard.test-matrix=" + runId));
  }
  assert.deepEqual(requests.map(r => r.url), ["/api/health", "/api/health", "/login"]
    .map(path => "http://127.0.0.1:12345" + path));
  assert.ok(requests.every(r => r.init.redirect === "manual"));
  assert.ok(docker.some(c => c[1] === "rm" && c.includes(containerId)));
  assert.ok(docker.some(c => c[1] === "image" && c[2] === "rm"));
  assert.ok(docker.filter(c => c[1] === "ps").every(c => c.includes("label=switchyard.test-matrix=" + runId)));
});

test("Docker removes partial resources on failure, rejects leaks in headers and bodies, and verifies removal", async () => {
  for (const scenario of [{ failedBuild: true }, { failedStart: true }, { httpFailure: true },
    { wrongServer: true }, { leak: true }, { leakHeader: true }, { stuck: true }]) {
    const { deps, calls, containerId } = dockerFixture(scenario);
    const result = await windowsDocker(options("windows-docker"), deps);
    assert.equal(result.status, "FAIL");
    assert.equal(result.teardownVerified, !scenario.stuck);
    assert.ok(calls.some(c => c[1] === "image" && c[2] === "rm"));
    if (!scenario.failedBuild) {
      const start = calls.find(c => c.includes("--detach"));
      const password = start.find(v => v.startsWith("DOKPLOY_PASSWORD=")).split("=")[1];
      assert.ok(!JSON.stringify(result).includes(password));
      assert.ok(start.includes("127.0.0.1:41111:3001"));
      assert.ok(calls.some(c => c[1] === "rm" && c.at(-1) === containerId));
    }
    if (scenario.leak || scenario.leakHeader) assert.match(JSON.stringify(result), /exposed a test credential/);
  }
});

test("Docker preflight blocks remote engines, Windows containers and existing tags without any removal", async () => {
  for (const scenario of [{ engine: "windows" }, { collision: true }, { endpoint: "ssh://example.invalid" }]) {
    const { deps, calls } = dockerFixture(scenario);
    const result = await windowsDocker(options("windows-docker"), deps);
    assert.equal(result.status, "BLOCKED");
    assert.ok(!calls.some(c => c.includes("build") || c.includes("rm")));
  }
});

test("Docker Desktop accepts local Windows named pipes and respects DOCKER_HOST overrides", async () => {
  const { deps } = dockerFixture({ endpoint: "npipe:////./pipe/dockerDesktopLinuxEngine" });
  const local = await windowsDocker(options("windows-docker"), deps);
  assert.equal(local.status, "PASS");
  const remote = await windowsDocker(options("windows-docker"), {
    ...deps, env: { DOCKER_HOST: "tcp://remote.example.invalid:2376" },
  });
  assert.equal(remote.status, "BLOCKED");
});

test("Docker retention is explicit, and interrupt without retention drains teardown once", async () => {
  const kept = dockerFixture();
  const result = await windowsDocker(options("windows-docker", ["--keep-artifacts"]), kept.deps);
  assert.equal(result.status, "PASS");
  assert.equal(result.teardownVerified, null);
  assert.ok(!kept.calls.some(c => c.includes("rm")));
  const events = new EventEmitter();
  const registry = cleanupRegistry(events);
  const { deps, calls } = dockerFixture({ starting: () => events.emit("SIGINT", "SIGINT") });
  const stopped = await windowsDocker(options("windows-docker"), { ...deps, registry });
  registry.dispose();
  assert.equal(stopped.status, "FAIL");
  assert.equal(stopped.teardownVerified, true);
  assert.equal(calls.filter(c => c[1] === "rm").length, 1);
});

test("Cursor Cloud tests KVM, Swarm and peer HTTP even without IPVS, then removes the overlay", async () => {
  for (const failedPeer of [false, true]) {
    const { deps, calls, networkId } = dockerFixture({ failedPeer });
    const result = await cursorCloud(options("cursor-cloud", ["--keep-artifacts"]), deps);
    assert.equal(result.status, failedPeer ? "FAIL" : "PASS");
    assert.equal(result.teardownVerified, true);
    for (const path of ["/dev/kvm", "/sys/module/vxlan", "/sys/module/overlay", "/sys/module/ip_vs"]) {
      assert.ok(calls.some(c => c.includes(path)));
    }
    assert.match(JSON.stringify(result), /ip_vs not loaded/);
    assert.ok(calls.some(c => c.includes("scripts/doctor.sh")));
    const create = calls.find(c => c[1] === "network" && c[2] === "create");
    assert.ok(create.includes("--attachable") && create.includes("overlay"));
    assert.ok(create.includes("switchyard.test-matrix=" + runId));
    const peers = calls.filter(c => c[1] === "run" && c.includes(create.at(-1)));
    assert.equal(peers.length, 2);
    assert.match(peers[1].at(-1), /http:\/\/sy-matrix-\w+-cursor:3001\/api\/health/);
    const remove = calls.findIndex(c => c[1] === "network" && c[2] === "rm" && c.at(-1) === networkId);
    assert.ok(remove > calls.findIndex(c => c[1] === "rm"));
    assert.ok(calls.slice(remove).some(c => c[1] === "network" && c[2] === "ls"));
    assert.ok(!calls.some(c => c[1] === "swarm"));
  }
});

test("Cursor Cloud blocks missing KVM or manager access without modifying Swarm", async () => {
  for (const scenario of [{ noKvm: true }, { worker: true }]) {
    const { deps, calls } = dockerFixture(scenario);
    const result = await cursorCloud(options("cursor-cloud"), deps);
    assert.equal(result.status, "BLOCKED");
    assert.ok(!calls.some(c => ["build", "run", "swarm", "network"].includes(c[1])));
  }
});

test("unified report schema, summary priority, Markdown escaping, teardown and alternate output paths", async t => {
  const metadata = {
    runId, branch: "topic/test", startedAt: "2026-10-01T00:00:00.000Z", finishedAt: "2026-10-01T00:00:01.500Z",
  };
  const results = ["PASS", "BLOCKED", "FAIL"].map((status, i) => ({
    target: targets[i], status, durationMs: 500, teardownVerified: [true, null, false][i],
    checks: [{ name: "probe", durationMs: 100, status, detail: "detail | <html>\nnext" }],
    ...(i ? { remediation: "Start the daemon." } : {}),
  }));
  const report = createReport({ ...metadata, targets: results });
  assert.deepEqual(Object.keys(report).sort(), [
    "schemaVersion", "runId", "startedAt", "finishedAt", "durationMs", "branch", "dryRun", "host", "summary", "targets",
  ].sort());
  assert.equal(report.schemaVersion, "1.0.0");
  assert.equal(report.durationMs, 1500);
  assert.equal(report.host.platform, process.platform);
  assert.deepEqual(report.summary, { total: 3, passed: 1, failed: 1, blocked: 1, skipped: 0, overall: "FAIL" });
  assert.equal(createReport({ ...metadata, targets: results.slice(0, 2) }).summary.overall, "BLOCKED");
  assert.equal(createReport({ ...metadata, targets: results.slice(0, 1) }).summary.overall, "PASS");
  assert.throws(() => createReport({ ...metadata, targets: [{ status: "bogus" }] }));
  const md = renderMarkdown(report);
  for (const expected of ["| Target | Result |", "Verified", "Unverified", "detail \\| &lt;html&gt; next",
    "Start the daemon.", "100 ms", "1.50 s"]) assert.ok(md.includes(expected));
  const dir = await temp(t);
  const paths = { json: join(dir, "custom", "out.json"), markdown: join(dir, "out.md") };
  await writeReports(report, paths);
  assert.deepEqual(JSON.parse(await readFile(paths.json, "utf8")), report);
  assert.equal(await readFile(paths.markdown, "utf8"), md);
  await assert.rejects(writeReports(report, { ...paths, json: paths.markdown }), /different paths/);
});

test("end-to-end all-target dry run writes a matching JSON and Markdown pair", async t => {
  const dir = await temp(t);
  const result = cli("--target", "all", "--dry-run", "--out-dir", dir);
  assert.ifError(result.error);
  assert.equal(result.status, 0);
  const report = JSON.parse(await readFile(join(dir, "report.json"), "utf8"));
  const markdown = await readFile(join(dir, "report.md"), "utf8");
  assert.equal(report.schemaVersion, "1.0.0");
  assert.equal(report.dryRun, true);
  assert.equal(report.summary.overall, "SKIPPED");
  assert.equal(report.summary.skipped, 3);
  assert.deepEqual(report.targets.map(r => r.target), targets);
  assert.ok(markdown.includes(report.runId));
  assert.ok(markdown.includes("Dry run"));
  for (const target of targets) assert.ok(markdown.includes("## " + target));
});

test("end-to-end blocked preflight writes remediation and exits nonzero", async t => {
  const dir = await temp(t);
  const result = spawnSync(process.execPath,
    ["scripts/test-matrix/run.mjs", "--target", "windows-docker", "--out-dir", dir], {
      cwd: root, stdio: "ignore", timeout: 15_000,
      env: { ...process.env, DOCKER_HOST: "ssh://remote.example.invalid", DOCKER_CONTEXT: "" },
    });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  const report = JSON.parse(await readFile(join(dir, "report.json"), "utf8"));
  assert.equal(report.summary.overall, "BLOCKED");
  assert.equal(report.summary.blocked, 1);
  assert.equal(report.targets[0].teardownVerified, null);
  assert.ok(report.targets[0].remediation);
  assert.match(await readFile(join(dir, "report.md"), "utf8"), /Next step/);
});
