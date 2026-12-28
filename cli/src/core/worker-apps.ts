import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

import { containsSwitchyardCredential } from "../../../dashboard/src/lib/credential-pattern.js";
import type { Task } from "../../../dashboard/src/lib/devices/types.js";
import { dockerHostUrl, run } from "./docker.js";
import { UserError } from "./errors.js";
import { probeEnvironment } from "./worker-machine.js";

type App = Extract<Task, { kind: "app" }>;
const helper = "busybox:1.37";
const builtins = ["nginx:alpine", "traefik/whoami:v1.11.0"];
const imagePattern = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)?(?::[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}|@sha256:[a-f0-9]{64})?$/;

export function hubImage(name: string): string {
  const namespace = name.split("/")[0]!;
  if (name.length > 255 || containsSwitchyardCredential(name) || !imagePattern.test(name) ||
    (name.includes("/") && (namespace.includes(".") || namespace === "localhost"))) throw new Error("Invalid image.");
  return "docker.io/" + (name.includes("/") ? "" : "library/") + name;
}

export function previewImages(additions: string[]) {
  const allowed = new Set(builtins);
  for (const image of additions) {
    try {
      hubImage(image);
      if (!image.includes(":")) throw new Error();
    } catch {
      throw new UserError("Use --allow-image with an exact Docker Hub image and tag or digest.");
    }
    allowed.add(image);
  }
  return allowed;
}

function hasPullSpace(dockerRoot: string) {
  // Docker Desktop can report a path inside its VM. In that case check the
  // filesystem holding the user's Docker Desktop data instead.
  for (const path of [dockerRoot, homedir()]) {
    try {
      const { bavail, bsize } = statfsSync(path);
      return bavail * bsize >= 512 * 1024 * 1024;
    } catch { /* The engine path may be private to Docker. */ }
  }
  return false;
}

// An isolated HOME can hide the active Docker context. An explicit socket
// bypasses context lookup entirely, even if the daemon fails to answer.
async function previewHost(env: NodeJS.ProcessEnv, socket?: string) {
  let host = socket?.startsWith("/") ? dockerHostUrl(socket) : socket ?? process.env.DOCKER_HOST;
  if (socket === undefined && (!host || process.env.DOCKER_CONTEXT)) {
    const result = await run("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
      { env: { ...env, DOCKER_CONTEXT: process.env.DOCKER_CONTEXT, DOCKER_CONFIG: process.env.DOCKER_CONFIG }, timeout: 5000 });
    if (result.code === 0) host = result.stdout.trim();
    else host = undefined;
  }
  const unix = /^unix:\/\/\/(?!\/)[^\\:?#\p{Cc}\p{Cf}\p{Cs}]+$/u;
  const pipe = /^npipe:\/\/\/\/\.\/pipe\/[\w.-]+$/;
  if (!host || containsSwitchyardCredential(host) || !(unix.test(host) || pipe.test(host))) {
    throw new UserError("Select a local Docker engine or pass --docker-socket with an absolute Unix socket path or a local npipe URL.");
  }
  return host;
}

// No ambient SSH/TCP engine, registry or proxy credentials.
export async function localEngine(additions: string[] = [], socket?: string) {
  const allowed = previewImages(additions);
  const env = probeEnvironment();
  const host = await previewHost(env, socket);
  const config = mkdtempSync(join(tmpdir(), "switchyard-preview-"));
  const args = ["--config", config, "--host", host];
  const execute = async (command: string[], timeout: number, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const process = spawn("docker", [...args, ...command], {
      env, timeout, signal, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    });
    let output = "";
    process.stdout.on("data", chunk => { if (output.length < 1024) output += chunk; });
    const [status] = await once(process, "close");
    if (status !== 0) throw new Error("Docker command failed.");
    return output.trim();
  };
  const lifetime = new AbortController();
  const dispose = () => {
    lifetime.abort();
    rmSync(config, { force: true, recursive: true });
  };
  // Only the three small fixed images can trigger a registry download.
  // Pin user-approved images from the local cache before accepting work.
  const pinned = new Map<string, Promise<string>>();
  const inspect = async (image: string, signal?: AbortSignal) => {
    // Image-declared anonymous volumes evade the read-only root policy.
    const id = await execute(["image", "inspect", "--format",
      '{{if not (index .Config "Volumes")}}{{.Id}}{{end}}', hubImage(image)], 5000, signal);
    if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw new Error("Unsupported image.");
    return id;
  };
  try {
    // A totally empty config can make Docker auto-discover an OS keychain.
    // A nonempty auths map with no matching registry disables that fallback.
    writeFileSync(join(config, "config.json"), JSON.stringify({ auths: { "unused.invalid": {} } }), { mode: 0o600 });
    if (await execute(["version", "--format", "{{.Server.Os}}"], 5000) !== "linux") throw new Error();
  } catch {
    dispose();
    throw new UserError(socket !== undefined
      ? "Could not reach a Linux Docker engine through --docker-socket. Check the path and start the selected engine."
      : "Start Docker with Linux containers, then retry --allow-apps. If HOME is isolated, pass --docker-socket with the absolute path to your engine's socket.");
  }
  try {
    for (const image of allowed) {
      if (!builtins.includes(image) && image !== helper) pinned.set(image, Promise.resolve(await inspect(image)));
    }
  } catch {
    dispose();
    throw new UserError("Pull each additional --allow-image locally first. Images declaring volumes are unsupported.");
  }
  async function pull(image: string) {
    const { signal } = lifetime;
    const root = await execute(["info", "--format", "{{.DockerRootDir}}"], 5000, signal);
    if (!hasPullSpace(root)) throw new Error("Insufficient space.");
    await execute(["pull", "--quiet", hubImage(image)], 120_000, signal);
    return inspect(image, signal);
  }
  async function imageId(image: string, signal: AbortSignal) {
    lifetime.signal.throwIfAborted();
    signal.throwIfAborted();
    let pending = pinned.get(image);
    if (!pending) {
      if (image !== helper && !builtins.includes(image)) throw new Error("Image not approved.");
      pending = pull(image).catch(error => {
        pinned.delete(image);
        throw error;
      });
      pinned.set(image, pending);
    }
    // A stopped lease withdraws only its own wait. Other previews using
    // the same helper or image can still start when the shared pull ends.
    const shared = pending;
    return new Promise<string>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      shared.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
  }
  const launch = (command: string[], options: { timeout?: number; signal?: AbortSignal } = {}) =>
    spawn("docker", [...args, ...command], { ...options, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  return { args, env, launch, execute, dispose, allowed, imageId };
}
export type Engine = Awaited<ReturnType<typeof localEngine>>;

const sandbox = ["--rm", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
  "--log-driver", "none", "--label", "traefik.enable=false", "--pull", "never"];

export function previewArgs(name: string, relay: string, id: string, portable = false) {
  const scratch = (path: string) => ["--tmpfs", path + ":rw,noexec,nosuid,nodev,size=32m,mode=1777"];
  return ["run", "-d", "--name", name, ...sandbox, "--user", "65532:65532", "--memory", "512m",
    "--memory-swap", "512m", "--cpus", "1", "--pids-limit", "128", ...scratch("/tmp"), ...scratch("/run"),
    ...scratch("/var/cache/nginx"), "--network", "container:" + relay, "--pid", "container:" + relay,
    ...(portable ? ["--volumes-from", relay] : []), id];
}

/** Loopback inside an isolated network namespace. Only this worker opens
 * a listening port. Never expose Docker, forward browser credentials across
 * ports or let an untrusted preview set cookies for the dashboard's host. */
export function previewServer(connect: () => Duplex) {
  const server = http.createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (incoming, outgoing) => {
    if (!incoming.url?.startsWith("/") || !["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(incoming.method ?? "")) {
      outgoing.writeHead(400).end();
      return;
    }
    const headers: http.OutgoingHttpHeaders = { Connection: "close" };
    for (const key of ["accept", "content-type", "content-length", "range", "if-none-match"]) {
      if (incoming.headers[key]) headers[key] = incoming.headers[key];
    }
    const fail = () => {
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(502).end();
    };
    let request: http.ClientRequest;
    try {
      request = http.request({
        method: incoming.method, path: incoming.url, headers, createConnection: connect, signal: AbortSignal.timeout(30_000),
      }, response => {
        response.on("error", fail);
        if (!response.statusCode || response.statusCode < 200 || response.statusCode > 599 ||
            (response.statusCode >= 300 && response.statusCode < 400 && response.statusCode !== 304)) {
          response.destroy();
          fail();
          return;
        }
        for (const key of ["content-type", "content-encoding", "content-length", "content-range", "etag"]) {
          if (response.headers[key]) outgoing.setHeader(key, response.headers[key]);
        }
        outgoing.setHeader("Cache-Control", "no-store");
        outgoing.setHeader("Referrer-Policy", "no-referrer");
        // Cookies are shared across ports. Give the preview an opaque origin
        // so browser code cannot read/write dashboard cookies or install a
        // persistent service worker on this ephemeral port.
        outgoing.setHeader("Content-Security-Policy", "sandbox allow-scripts allow-forms; default-src 'self' data: blob: 'unsafe-inline'; form-action 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'");
        outgoing.setHeader("Cross-Origin-Opener-Policy", "same-origin");
        outgoing.setHeader("X-Content-Type-Options", "nosniff");
        outgoing.writeHead(response.statusCode ?? 502);
        response.pipe(outgoing);
      });
    } catch { fail(); return; }
    request.on("error", fail);
    outgoing.once("close", () => request.destroy());
    incoming.pipe(request);
  });
  server.maxConnections = 16;
  return server;
}

export async function healthy(port: number, host: string, signal: AbortSignal) {
  return new Promise<boolean>(resolve => {
    const request = http.get({ host, port, agent: false, signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) }, response => {
      resolve(!!response.statusCode && response.statusCode >= 200 && response.statusCode < 300);
      response.destroy();
    });
    request.on("error", () => resolve(false));
  });
}

// An anonymous volume is removed with the two --rm containers even after a
// worker crash. tmpfs bounds both file contents and inode use. The helper
// keeps this mount alive from restore until teardown, including app startup.
const dataVolume = 'type=volume,target=/data,volume-nocopy,volume-driver=local,volume-opt=type=tmpfs,volume-opt=device=tmpfs,' +
  '"volume-opt=o=size=32m,nr_inodes=4096,uid=65532,gid=65532,mode=0700,noexec,nosuid,nodev"';

export async function withAppSandbox(engine: Engine, app: App, signal: AbortSignal, portable: boolean, serve: (sandbox: {
  name: string; relay: string; active: AbortSignal; connect: () => Duplex; start: () => Promise<string>;
}) => Promise<void>) {
  if (!engine.allowed.has(app.image)) throw new Error("Image not approved.");
  const id = await engine.imageId(app.image, signal);
  const relayId = await engine.imageId(helper, signal);
  signal.throwIfAborted();
  const name = "sy-preview-" + randomUUID();
  const relay = name + "-relay";
  // The helper owns a private PID namespace. Its exit (including lost
  // stdin or a frozen worker) makes the kernel reap the preview as well.
  const watchdog = engine.launch(["run", "--name", relay, "-i", ...sandbox, "--user", "65534:65534",
    "--memory", portable ? "128m" : "32m", "--cpus", "0.25", "--pids-limit", "32", "--network", "none",
    ...(portable ? ["--memory-swap", "128m", "--mount", dataVolume] : []),
    "--sysctl", "net.ipv4.ip_unprivileged_port_start=0", relayId, "sh", "-c",
    "echo ready; while read -r -t 30 tick; do :; done"]);
  watchdog.stderr.resume();
  const lost = new AbortController();
  watchdog.on("error", () => lost.abort());
  watchdog.on("close", () => lost.abort());
  watchdog.stdin.on("error", () => lost.abort());
  const active = AbortSignal.any([signal, lost.signal]);
  const tick = setInterval(() => watchdog.stdin.write("keep\n"), 3000);
  const connect = () => {
    active.throwIfAborted();
    const child = engine.launch(["exec", "-i", relay, "nc", "127.0.0.1", String(app.port)], { timeout: 35_000 });
    child.stderr.resume();
    const socket = Duplex.from({ readable: child.stdout, writable: child.stdin });
    child.once("error", () => socket.destroy(new Error("Relay unavailable.")));
    socket.once("close", () => child.kill());
    return socket;
  };
  try {
    await once(watchdog.stdout, "data", { signal: AbortSignal.any([active, AbortSignal.timeout(10_000)]) });
    const start = () => engine.execute(previewArgs(name, relay, id, portable), 15_000, active);
    await serve({ name, relay, active, connect, start });
  } finally {
    clearInterval(tick);
    watchdog.stdin.end();
    try {
      await engine.execute(["rm", "-f", "-v", name, relay], 6000);
    } catch { /* --rm and watchdog exit normally race this cleanup. */ }
    watchdog.kill();
  }
}

export async function hostApp(engine: Engine, app: App, host: string, signal: AbortSignal, ready: (port: number) => void) {
  await withAppSandbox(engine, app, signal, false, async ({ active, connect, start }) => {
    await start();
    const server = previewServer(connect);
    try {
      server.listen(0, host);
      await once(server, "listening", { signal: active });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error();
      let failures = 0;
      let started = false;
      for (;;) {
        active.throwIfAborted();
        if (await healthy(address.port, host, active)) {
          if (!started) ready(address.port);
          started = true;
          failures = 0;
        } else if (++failures >= (started ? 2 : 20)) {
          throw new Error("Application is unhealthy.");
        }
        await delay(started ? 5000 : 750, undefined, { signal: active });
      }
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
}
