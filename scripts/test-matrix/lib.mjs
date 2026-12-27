import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs as parse } from "node:util";

export const root = fileURLToPath(new URL("../../", import.meta.url));
export const targets = ["windows-docker", "cursor-cloud", "gcp"];
export const usage = `node scripts/test-matrix/run.mjs --target <windows-docker|cursor-cloud|gcp|all>
  [--branch <ref>] [--dry-run] [--json <path>] [--markdown <path>] [--out-dir <dir>]
  [--project <project>] [--zone <zone>] [--ssh-key <path>] [--ssh-user <user>]
  [--machine-type <type>] [--port <port>] [--keep-artifacts]`;

export function makeRunId() {
  return `sy-matrix-${randomBytes(8).toString("hex")}`;
}

// The ref is also passed through the remote SSH shell. Accept only simple Git refs.
export function assertRef(ref) {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(ref) || ref.includes("..")) {
    throw new Error("Choose a simple branch, tag or commit SHA for --branch.");
  }
}

export function parseArgs(args) {
  const options = {};
  for (const key of ["target", "branch", "json", "markdown", "out-dir", "project", "zone",
    "ssh-key", "ssh-user", "machine-type", "port"]) options[key] = { type: "string" };
  for (const key of ["dry-run", "keep-artifacts", "help"]) options[key] = { type: "boolean" };
  const { values: v, tokens } = parse({ args, options, tokens: true });
  if (v.help) return { help: true };
  if (new Set(tokens.map(t => t.name)).size !== tokens.length) throw new Error("Duplicate option.");
  if (![...targets, "all"].includes(v.target)) throw new Error("Specify a valid --target.");
  for (const [key, value] of Object.entries(v)) {
    if (typeof value === "string" && !value.trim()) throw new Error(`Missing value for --${key}.`);
  }
  if (v.branch) assertRef(v.branch);
  if (v.port && (!/^[0-9]+$/.test(v.port) || +v.port < 1 || +v.port > 65535)) {
    throw new Error("--port must be an integer from 1 to 65535.");
  }
  for (const key of ["project", "zone", "machine-type"]) {
    if (v[key] && !/^[a-z0-9][a-z0-9-]*$/.test(v[key])) throw new Error(`Invalid --${key}.`);
  }
  if (v["ssh-user"] && !/^[a-z_][a-z0-9_-]{0,31}$/.test(v["ssh-user"])) {
    throw new Error("Invalid --ssh-user.");
  }
  return {
    target: v.target, branch: v.branch, dryRun: !!v["dry-run"], keepArtifacts: !!v["keep-artifacts"],
    port: v.port ? +v.port : 0, json: v.json, markdown: v.markdown,
    outDir: v["out-dir"] ?? "test-matrix-artifacts",
    project: v.project ?? "switchyard-dev", zone: v.zone ?? "us-east1-b",
    machineType: v["machine-type"] ?? "e2-standard-2", provisioningModel: "SPOT",
    sshKey: v["ssh-key"] ?? "~/.ssh/switchyard_gcp", sshUser: v["ssh-user"] ?? "switchyard-box",
  };
}

export function assertSafeVmName(name) {
  if (typeof name !== "string" || /^(switchyard-dev-1$|prod|live)/i.test(name)
      || !/^switchyard-e2e-tmp-[a-z0-9-]+$/.test(name) || name.endsWith("-") || name.length > 63) {
    throw new Error("Refusing protected or non-ephemeral VM name.");
  }
  return name;
}

export function availablePort(port = 0, listenServer = createServer) {
  return new Promise((resolve, reject) => {
    const server = listenServer();
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      const chosen = server.address().port;
      server.close(err => err ? reject(err) : resolve(chosen));
    });
  });
}

// Only diagnostics explicitly written by the harness may reach a report. In
// particular, never serialize SSH output, gcloud JSON, HTTP bodies or env args.
export class CheckError extends Error {}
export function ensure(condition, message) {
  if (!condition) throw new CheckError(message);
}

export async function runCommand(file, args, { cwd = root, input, timeout = 60_000, signal } = {}) {
  signal?.throwIfAborted();
  const windowsCmd = process.platform === "win32" && file === "gcloud";
  if (windowsCmd) {
    // Cloud SDK ships a .cmd shim. Only fixed flags and validated identifiers
    // can reach cmd.exe. Send the SSH key through stdin, never the command line.
    ensure(args.every(arg => /^[a-zA-Z0-9_=.:,/-]+$/.test(arg)), "Invalid gcloud argument.");
    file = "cmd.exe";
    args = ["/d", "/s", "/c", "gcloud.cmd", ...args];
  }
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd, windowsHide: true, detached: process.platform !== "win32",
      env: { ...process.env, CLOUDSDK_CORE_DISABLE_PROMPTS: "1", GIT_TERMINAL_PROMPT: "0" },
    });
    let stdout = "", stderr = "", stopped = false;
    const stop = () => {
      if (stopped || !child.pid) return;
      stopped = true;
      // Docker Buildx and the Cloud SDK can leave descendants holding the
      // output pipes open. Stop the whole command tree before waiting for close.
      if (process.platform === "win32") {
        const kill = spawn("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"],
          { windowsHide: true, stdio: "ignore" });
        kill.once("error", () => child.kill());
        kill.once("exit", code => { if (code) child.kill(); });
      } else {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      }
    };
    const timer = setTimeout(stop, timeout);
    signal?.addEventListener("abort", stop, { once: true });
    child.stdout.setEncoding("utf8").on("data", chunk => {
      stdout += chunk;
      if (stdout.length > 32 * 1024 * 1024) stop();
    });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-8192); });
    child.stdin.on("error", () => {}); // An early exit may close the pipe before the upload finishes.
    child.stdin.end(input);
    child.once("error", reject);
    child.once("close", code => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      resolve({ code: stopped ? -1 : code, stdout, stderr });
    });
  });
}

export async function checked(run, file, args, options) {
  const result = await run(file, args, options);
  ensure(result.code === 0, result.code === -1 ? `${file} timed out or was interrupted.` :
    `${file} exited with code ${result.code}.`);
  return result.stdout.trim();
}

// Don't race a pending create with a delete. Signals cancel polling and long
// smoke commands, then the ordinary finally block drains the stack exactly once.
// Cleanup commands use the original, uncancelled runner.
export function cleanupRegistry(events = process) {
  const controller = new AbortController();
  const interrupt = signal => controller.abort(signal);
  for (const signal of ["SIGINT", "SIGTERM"]) events.on(signal, interrupt);
  const callbacks = [];
  return {
    signal: controller.signal,
    add(callback) { callbacks.push(callback); },
    async drain() {
      while (callbacks.length) await callbacks.pop()();
    },
    dispose() {
      for (const signal of ["SIGINT", "SIGTERM"]) events.off(signal, interrupt);
    },
  };
}

// A target's lifecycle is shared by the CLI and the injectable unit tests.
export async function runTarget(target, options, deps, plan, execute) {
  const start = Date.now();
  const result = { target, status: "PASS", durationMs: 0, checks: [], teardownVerified: null };
  if (options.dryRun) {
    result.status = "SKIPPED";
    result.checks = plan.map(name => ({ name, status: "SKIPPED", durationMs: 0 }));
    return result;
  }
  const registry = deps.registry ?? cleanupRegistry();
  const { signal } = registry;
  const run = deps.run ?? runCommand;
  const wait = deps.wait ?? (ms => sleep(ms, undefined, { signal }));
  const hint = message => { result.remediation = [result.remediation, message].filter(Boolean).join(" "); };
  async function step(name, remediation, action, failure = "FAIL", cleanup = false) {
    const check = { name, status: "PASS" };
    result.checks.push(check);
    const t = Date.now();
    try {
      if (!cleanup) signal.throwIfAborted();
      const detail = await action();
      if (detail) check.detail = detail;
      if (!cleanup) signal.throwIfAborted();
    } catch (error) {
      check.status = result.status = signal.aborted ? "FAIL" : failure;
      check.detail = signal.aborted && !cleanup ? "Interrupted." :
        error instanceof CheckError ? error.message : "Check could not complete.";
      hint(remediation);
      if (!cleanup) throw error;
      result.teardownVerified = false;
    } finally {
      check.durationMs = Date.now() - t;
    }
  }
  function defer(name, remediation, action, { resource = true } = {}) {
    registry.add(async () => {
      await step(name, remediation, action, "FAIL", true);
      if (resource) result.teardownVerified ??= true;
    });
  }
  try {
    await execute({
      result, signal, wait, run, defer, step,
      preflight: (name, remediation, action) => step(name, remediation, action, "BLOCKED"),
      command: (file, args, opts) => checked(run, file, args, { signal, ...opts }),
    });
  } catch (error) {
    if (result.status === "PASS") {
      result.status = "FAIL";
      hint(error instanceof CheckError ? error.message : "Check the target configuration and retry.");
    }
  } finally {
    await registry.drain();
    if (!deps.registry) registry.dispose();
    if (signal.aborted) {
      result.status = "FAIL";
      hint("The run was interrupted. Check teardown before retrying.");
    }
    result.durationMs = Date.now() - start;
  }
  return result;
}
