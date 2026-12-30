import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

import { UserError } from "./errors.js";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  /** Bound daemon probes even when the socket accepts but hangs. */
  timeout?: number;
  input?: string;
  /**
   * Don't close the input while the command runs. Some connections to Docker, such
   * as WSL's `localhost`, lose the answer as soon as one side stops sending.
   */
  keepInputOpen?: boolean;
  env?: NodeJS.ProcessEnv;
  /**
   * Needed on Windows for .cmd shims (npm, claude): Node refuses to spawn
   * them without a shell. Only use with fixed, trusted argument lists.
   */
  shell?: boolean;
}

/**
 * Node deprecated shell:true with an args array (DEP0190) — when a shell is
 * requested, hand it one pre-joined command line instead.
 */
function shellJoin(cmd: string, args: string[]): string {
  return [cmd, ...args.map((a) => (/[\s"']/.test(a) ? `"${a.replaceAll('"', '\\"')}"` : a))].join(" ");
}

/** Spawn and capture. ENOENT resolves as code 127 instead of throwing. */
export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = opts.shell
      ? spawn(shellJoin(cmd, args), [], { env: opts.env ?? process.env, shell: true, windowsHide: true })
      : spawn(cmd, args, { env: opts.env ?? process.env, windowsHide: true, timeout: opts.timeout });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => (stdout += d));
    child.stderr?.on("data", (d) => (stderr += d));
    child.on("error", (err) => resolve({ code: 127, stdout, stderr: String(err) }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    // A command can fail before it has read everything. Its exit code says so.
    child.stdin?.on("error", () => {});
    if (opts.input !== undefined) child.stdin?.write(opts.input);
    if (!opts.keepInputOpen) child.stdin?.end();
  });
}

/**
 * Spawn with the user's terminal attached (progress bars, sudo prompts).
 * windowsHide matters when the caller is a GUI process (the desktop app):
 * without it every docker.exe spawn flashes a console window. In a terminal
 * the child inherits the existing console, so the flag is a no-op there.
 */
export function runInherit(cmd: string, args: string[], opts: Omit<RunOptions, "input"> = {}): Promise<number> {
  return new Promise((resolve) => {
    const child = opts.shell
      ? spawn(shellJoin(cmd, args), [], { stdio: "inherit", env: opts.env ?? process.env, shell: true, windowsHide: true })
      : spawn(cmd, args, { stdio: "inherit", env: opts.env ?? process.env, windowsHide: true });
    child.on("error", () => resolve(127));
    child.on("close", (code) => resolve(code ?? 1));
  });
}

/**
 * How every docker command is invoked. Defaults to `docker` on PATH with the
 * caller's environment; probeDocker() reroutes it (CLI path and/or
 * DOCKER_HOST) when an alternative macOS engine is adopted.
 */
let dockerCommand = "docker";
let dockerExtraEnv: Record<string, string> = {};
const startupContext = new AsyncLocalStorage<{ name?: string; host: string; discover?: boolean; command?: string }>();

function explicitTarget() {
  const explicit = process.env.DOCKER_HOST || process.env.DOCKER_CONTEXT;
  if (explicit && dockerExtraEnv.DOCKER_HOST) {
    dockerCommand = "docker";
    dockerExtraEnv = {};
  }
  return explicit;
}

async function inspectDesktopContext(allowBundled = false) {
  // Read name and endpoint together. A developer may have switched the CLI
  // default to an SSH server while Desktop was launching in the background.
  const args = ["context", "inspect", "--format", "{{.Name}} {{.Endpoints.docker.Host}}"];
  let command: string | undefined;
  let current = await docker(args, { timeout: 5_000 });
  if (allowBundled && current.code === 127 && process.platform === "darwin") {
    // OrbStack can supply the only CLI. Still inspect the selected context
    // before contacting a daemon, so an implicit SSH context is never probed.
    command = darwinEngineCandidates(homedir()).find(c => c.cliPath && existsSync(c.cliPath))?.cliPath;
    if (command) current = await run(command, args, { timeout: 5_000 });
  }
  const [, name, host] = /^(\S+) (.+)$/.exec(current.stdout.trim()) ?? [];
  return current.code === 0 && name && host ? { name, host, command } : undefined;
}

/** Keep one startup on the selected context. Never change Docker's global
 * selection, override a socket (including OrbStack/Colima), or pin a retry. */
export async function withDesktopDockerContext<T>(start: () => Promise<T>, requireLocal = false): Promise<T> {
  const outer = startupContext.getStore();
  if (outer && (!requireLocal || !outer.name)) return start();
  const explicit = explicitTarget();
  const host = dockerExtraEnv.DOCKER_HOST || (!process.env.DOCKER_CONTEXT && process.env.DOCKER_HOST);
  if (!requireLocal && (host || explicit)) return start();
  if (host) {
    assertLocalEngine(host);
    return startupContext.run({ host }, start);
  }
  const context = outer ?? await inspectDesktopContext(requireLocal && !explicit);
  if (!context) {
    throw new UserError("Could not identify the Docker context. Wait for Docker to finish switching, check `docker context show`, then try again.");
  }
  assertLocalEngine(context.host);
  // A context name can resolve differently under sudo, or be edited between
  // the preflight and a write. Local proxy operations pin the endpoint itself.
  if (requireLocal) return startupContext.run({
    host: context.host, command: context.command, discover: !explicit && !outer && context.name === "default",
  }, start);
  return startupContext.run(context, start);
}

function isLocalEngine(host: string): boolean {
  return /^unix:\/\/\/(?!\/)[^\\:?#\p{Cc}\p{Cf}\p{Cs}]+$/u.test(host) ||
    /^(?:npipe:\/\/\/\/\.\/pipe\/[\w.-]+|tcp:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+)$/i.test(host);
}

function assertLocalEngine(host: string) {
  if (!isLocalEngine(host)) {
    throw new UserError("The selected Docker context is not local. Check `docker context show`, select your local engine, then try again.");
  }
}

function dockerEnv(env = process.env): NodeJS.ProcessEnv {
  const context = startupContext.getStore();
  const result = { ...env, ...dockerExtraEnv };
  if (context?.name) result.DOCKER_CONTEXT = context.name;
  else if (context) {
    delete result.DOCKER_CONTEXT;
    result.DOCKER_HOST = context.host;
  }
  return result;
}

/** Pass the same local endpoint through bash and sudo, where even the default
 * context may point at a different engine. The script verifies its identity. */
export async function localDockerScriptEnv(): Promise<string[]> {
  return withDesktopDockerContext(async () => {
    const host = startupContext.getStore()!.host;
    const info = await docker(["info", "--format", "{{.ID}}"], { timeout: 10_000 });
    const id = info.stdout.trim();
    if (info.code !== 0 || !/^[\w.:-]+$/.test(id)) throw new UserError("Could not verify the local Docker engine for the proxy.");
    return [`DOCKER_HOST=${host}`, "DOCKER_CONTEXT=", `SWITCHYARD_EXPECTED_DOCKER_ID=${id}`];
  }, true);
}

/** Identify the selected engine, including a named profile or a symlink at
 * /var/run/docker.sock. Merely having Colima installed says nothing about
 * the daemon currently in use. Docker gives DOCKER_CONTEXT precedence. */
export async function desktopEngineName(): Promise<string> {
  if (process.platform === "win32") return "Docker Desktop";
  if (process.platform !== "darwin") return "Docker";
  const env = dockerEnv();
  const host = startupContext.getStore()?.host ?? (env.DOCKER_HOST && !env.DOCKER_CONTEXT
    ? env.DOCKER_HOST : (await inspectDesktopContext())?.host);
  if (!host?.startsWith("unix:///")) return "Docker";
  const socket = host.slice("unix://".length);
  const paths = [socket];
  try {
    paths.push(realpathSync.native(socket));
  } catch {
    // A stopped engine may not have created its socket yet.
  }
  if (paths.some(path => /\/\.colima\/(?:[^/]+\/)?docker\.sock$/.test(path))) return "Colima";
  if (paths.some(path => /\/\.orbstack\/run\/docker\.sock$/.test(path))) return "OrbStack";
  if (paths.some(path => /\/\.docker\/run\/docker\.sock$/.test(path))) return "Docker Desktop";
  return "Docker";
}

/** Colima-only publish and dashboard host mappings. Linux and Windows stay false. */
export async function usingColima(): Promise<boolean> {
  return (await desktopEngineName()) === "Colima";
}

export const docker = (args: string[], opts: RunOptions = {}): Promise<RunResult> =>
  run(startupContext.getStore()?.command ?? dockerCommand, args, { ...opts, env: dockerEnv(opts.env) });

export async function dockerOk(args: string[]): Promise<boolean> {
  return (await docker(args)).code === 0;
}

export const dockerInherit = (args: string[], opts: Omit<RunOptions, "input"> = {}): Promise<number> =>
  runInherit(startupContext.getStore()?.command ?? dockerCommand, args, { ...opts, env: dockerEnv(opts.env) });

export type DockerAvailability = "ok" | "no-cli" | "no-daemon";

export async function dockerAvailability(): Promise<DockerAvailability> {
  const res = await docker(["version", "--format", "{{.Server.Version}}"], { timeout: 10_000 });
  return availabilityFromResult(res);
}

function availabilityFromResult(res: RunResult): DockerAvailability {
  if (res.code === 127) return "no-cli";
  if (res.code !== 0) return "no-daemon";
  return "ok";
}

/** Socket access is distinct from a stopped daemon; no sudo wrapper is needed for docker-group users. */
export function dockerPermissionHint(stderr: string): string | undefined {
  if (!/(?:permission denied|EACCES|operation not permitted)/i.test(stderr) || !/(?:daemon socket|\.sock\b)/i.test(stderr)) return undefined;
  return "Docker socket access denied. For API-only access, configure dokployUrl and your Dokploy credentials. For host administration, the docker group grants root-equivalent access: sudo usermod -aG docker $USER, then log in again.";
}

/** Read only published port metadata; inspecting a container's env would expose host secrets. */
export async function containerPortBinding(name: string, targetPort: number): Promise<{ host: string; port: number } | undefined> {
  const result = await docker(["container", "inspect", name, "--format",
    "{{if .State.Running}}{{json .NetworkSettings.Ports}}{{else}}{{json .HostConfig.PortBindings}}{{end}}"]);
  if (result.code !== 0) return undefined;
  try {
    const value: unknown = JSON.parse(result.stdout);
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const bindings = (value as Record<string, unknown>)[`${targetPort}/tcp`];
    if (!Array.isArray(bindings)) return undefined;
    let first: { host: string; port: number } | undefined;
    for (const binding of bindings) {
      if (!binding || typeof binding !== "object" || typeof binding.HostPort !== "string" || !/^\d+$/.test(binding.HostPort)) continue;
      const port = Number(binding.HostPort);
      const host = binding.HostIp;
      if (typeof host !== "string" || (host && !isIP(host))) continue;
      if (port < 1 || port > 65535) continue;
      // Prefer an all-interfaces publish so status reports the exposure even
      // when Docker lists a separate loopback mapping first.
      if (!host || host === "0.0.0.0" || host === "::") return { host, port };
      first ??= { host, port };
    }
    return first;
  } catch { /* A missing or older Docker response means the binding is unknown. */ }
  return undefined;
}

export function dashboardBindingUrl(binding: { host: string; port: number }): string {
  const { host, port } = binding;
  if (host === "::") return `http://[::1]:${port}`;
  if (!host || host === "0.0.0.0") return `http://127.0.0.1:${port}`;
  return `http://${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
}

// ---- alternative engines (macOS) ------------------------------------------
// Switchyard needs a Docker daemon with Swarm support — NOT Docker Desktop
// specifically. On macOS, OrbStack and Colima both run Swarm-capable Linux
// VMs (`docker swarm init` works in either), so when the default `docker`
// lookup fails we probe their well-known sockets and adopt the first daemon
// that answers, instead of telling the user to install Docker Desktop.

export interface EngineCandidate {
  name: "OrbStack" | "Colima";
  socketPath: string;
  /** A docker CLI the engine bundles, usable when `docker` isn't on PATH. */
  cliPath?: string;
}

/** Pure: well-known macOS engine locations, probed in order. */
export function darwinEngineCandidates(home: string): EngineCandidate[] {
  return [
    {
      name: "OrbStack",
      socketPath: join(home, ".orbstack", "run", "docker.sock"),
      cliPath: join(home, ".orbstack", "bin", "docker"),
    },
    // Colima relies on a separately installed docker CLI, so no cliPath.
    { name: "Colima", socketPath: join(home, ".colima", "default", "docker.sock") },
  ];
}

/** Pure: the DOCKER_HOST value for a unix socket. */
export function dockerHostUrl(socketPath: string): string {
  return `unix://${socketPath}`;
}

/**
 * Pure: remediation hint when engine sockets exist but none could be adopted.
 * `haveCli` = a docker CLI was available to probe with (on PATH or bundled),
 * so the failure means the daemon behind the socket didn't answer.
 */
export function engineFallbackHint(found: EngineCandidate[], haveCli: boolean): string | undefined {
  const first = found[0];
  if (!first) return undefined;
  const list = found.map((c) => `${c.name} (${c.socketPath})`).join(" and ");
  if (!haveCli) {
    return (
      `Found an engine socket for ${list}, but no docker CLI to drive it. ` +
      "Install one (e.g. `brew install docker`) and re-run — Switchyard will detect the engine automatically."
    );
  }
  return (
    `Found an engine socket for ${list}, but the daemon didn't answer on it. ` +
    "Start the engine (OrbStack: open the app; Colima: `colima start`) and re-run, " +
    `or point docker at it yourself: export DOCKER_HOST=${dockerHostUrl(first.socketPath)}`
  );
}

export interface DockerProbe {
  availability: DockerAvailability;
  /** Set when an alternative engine was adopted for all docker commands. */
  engine?: string;
  /** Remediation hint when not "ok" and a known engine socket was seen. */
  hint?: string;
}

/**
 * Discover alternative macOS sockets only when Docker's default local
 * context is unavailable. A named context may deliberately be stopped.
 */
export async function probeDocker(): Promise<DockerProbe> {
  // Never substitute another daemon for an explicit choice, even after a
  // previous probe in this process adopted a fallback socket.
  const explicit = explicitTarget();
  const context = startupContext.getStore();
  const discover = context?.discover;
  if (context) context.discover = false; // Only the first preflight can select an engine.
  else if (process.platform === "darwin" && !explicit) {
    // A fresh startup or Desktop retry must see a later `docker context use`,
    // even if the last socket we discovered is still answering.
    dockerCommand = "docker";
    dockerExtraEnv = {};
  }
  const result = await docker(["version", "--format", "{{.Server.Version}}"], { timeout: 10_000 });
  let availability = availabilityFromResult(result);
  if (availability === "ok") return { availability };
  if (process.platform !== "darwin" || explicit || (context && !discover)) {
    const hint = process.platform === "linux" ? dockerPermissionHint(result.stderr) : undefined;
    return hint ? { availability, hint } : { availability };
  }

  const present = darwinEngineCandidates(homedir()).filter((c) => existsSync(c.socketPath));
  if (!context) {
    const selected = await inspectDesktopContext(true);
    if (!selected) {
      const hint = availability === "no-cli" ? engineFallbackHint(present, false) : undefined;
      return hint ? { availability, hint } : { availability };
    }
    if (!isLocalEngine(selected.host)) return { availability: "no-daemon" };
    if (selected.command) {
      // A bundled CLI can drive the selected context, even a Colima profile.
      // Finding that CLI alone does not authorize choosing its own socket.
      dockerCommand = selected.command;
      availability = await dockerAvailability();
      if (availability === "ok") return { availability };
    }
    if (selected.name !== "default") return { availability };
  }

  const cli = context?.command ?? dockerCommand;
  if (availability === "no-cli") return { availability, hint: engineFallbackHint(present, false) };
  for (const cand of present) {
    const host = dockerHostUrl(cand.socketPath);
    const res = await run(cli, ["version", "--format", "{{.Server.Version}}"], {
      env: { ...process.env, DOCKER_HOST: host }, timeout: 10_000,
    });
    if (res.code === 0) {
      if (context) {
        context.command = cli;
        context.host = host;
      } else {
        dockerCommand = cli;
        dockerExtraEnv = { DOCKER_HOST: host };
      }
      return { availability: "ok", engine: `${cand.name} (DOCKER_HOST=${host})` };
    }
  }
  return { availability, hint: engineFallbackHint(present, true) };
}

/** `docker <list cmd> --format json` emits NDJSON — one object per line. */
export function parseJsonLines<T>(raw: string): T[] {
  return raw
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as T);
}
