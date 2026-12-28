import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Command } from "commander";
import { z } from "zod";

import { AI_PROBE_HEADER } from "../../../dashboard/src/lib/ai-completion.js";
import { containsSwitchyardCredential } from "../../../dashboard/src/lib/credential-pattern.js";
import type { WorkerAction } from "../../../dashboard/src/lib/devices/types.js";
import { dashboardOrigin, HttpError, requestJson } from "../core/cluster-api.js";
import { configPath, writePrivateFile } from "../core/config.js";
import { withSessionLock } from "../core/dokploy-session.js";
import { UserError } from "../core/errors.js";
import { askPassword } from "../core/prompts.js";
import { sha256 } from "../core/util.js";
import { enrollment, WorkerLeases } from "../core/worker.js";
import { localEngine } from "../core/worker-apps.js";
import { detectGpu, discoverModels, localProvider, machineIp, machineSnapshot, type Provider } from "../core/worker-machine.js";

type JoinFlags = {
  name?: string;
  allowApps?: boolean;
  dockerSocket?: string;
  allowImage?: string[];
  directApps?: boolean;
  lan?: boolean;
  slots?: string;
  ollama?: string;
  openai?: string;
  pair?: boolean;
};

async function pairingCode(signal: AbortSignal) {
  signal.throwIfAborted();
  let code = "";
  if (process.stdin.isTTY) code = await askPassword({ message: "Enter the one-time pairing code from Devices" });
  else {
    const stop = () => process.stdin.destroy();
    signal.addEventListener("abort", stop, { once: true });
    try {
      for await (const chunk of process.stdin) {
        code += chunk;
        if (code.length > 256 || code.includes("\n")) break;
      }
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }
  if (!/^sy_pair_[\w-]{32}$/.test(code.trim())) {
    throw new UserError("Enter a one-time code from Devices using the masked prompt or standard input.");
  }
  return code.trim();
}

function savedSession(path: string, origin: string) {
  let fd: number | undefined;
  try {
    const entry = lstatSync(path);
    if (!entry.isFile()) throw new Error();
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.ino !== entry.ino || stat.dev !== entry.dev || stat.size > 4096 ||
        (process.platform !== "win32" && ((stat.mode & 0o077) || stat.uid !== process.getuid?.()))) throw new Error();
    const value = JSON.parse(readFileSync(fd, "utf8"));
    if (value.origin !== origin) throw new Error();
    return enrollment.parse(value.session);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new UserError("The saved enrollment is invalid or has unsafe permissions. Use --pair to replace it.");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function serve(origin: string, path: string, flags: JoinFlags, signal: AbortSignal) {
  const slots = Number(flags.slots ?? 1);
  if (!Number.isInteger(slots) || slots < 1 || slots > 16) throw new UserError("Use --slots with a number from 1 to 16.");
  if (flags.lan && !flags.allowApps) throw new UserError("--lan requires --allow-apps.");
  if (flags.directApps && !flags.allowApps) throw new UserError("--direct-apps requires --allow-apps.");
  if (flags.dockerSocket !== undefined && !flags.allowApps) throw new UserError("--docker-socket requires --allow-apps.");
  if (flags.allowImage?.length && !flags.allowApps) throw new UserError("--allow-image requires --allow-apps.");
  const name = (flags.name ?? hostname()).trim();
  if (containsSwitchyardCredential(name)) throw new UserError("Choose a device name without credentials.");
  if (!name || name.length > 100 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(name)) throw new UserError("Choose a name of 1–100 printable characters.");
  const providers: Provider[] = [];
  if (flags.ollama !== undefined) providers.push(localProvider("ollama", flags.ollama));
  if (flags.openai !== undefined) providers.push(localProvider("openai", flags.openai));
  const snapshotIp = machineIp(!!flags.lan);
  const url = new URL("/api/devices/worker", origin);
  const send = (token: string, body: WorkerAction) => requestJson(url, body, {
    Authorization: "Bearer " + token, ...(body.action === "poll" && { [AI_PROBE_HEADER]: "1" }),
  }, body.action === "leave" ? AbortSignal.timeout(3500) : AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
  let session = flags.pair ? undefined : savedSession(path, origin);
  let resuming = !!session;
  const engine = flags.allowApps ? await localEngine(flags.allowImage, flags.dockerSocket) : undefined;
  const directApps = !!(flags.lan || flags.directApps);
  const portable = !!engine && !directApps;
  let leases: WorkerLeases | undefined;
  try {
    // The PID namespace watchdog must be able to kill frozen tasks even if
    // the worker itself dies mid-checkpoint. The v1 freezer can defer SIGKILL
    // until thaw, pinning both containers and their anonymous volume.
    if (engine && portable && await engine.execute(["info", "--format", "{{.CgroupVersion}}"], 5000, signal)
      .catch(() => "") !== "2") {
      throw new UserError("Portable apps require a Linux Docker engine with cgroup v2. Use --direct-apps for stateless previews.");
    }
    const [gpu, available] = await Promise.all([detectGpu(), discoverModels(providers, signal)]);
    let models = available;
    let nextCheck = Date.now() + 30_000;
    if (providers.length && !models.size) console.error("No local models found yet. Discovery will retry every 30 seconds.");
    if (portable) console.error("Portable Docker apps enabled. The dashboard receives app replies and /data backups.");
    else if (engine) console.error("Stateless Docker previews enabled" + (flags.lan ? " on the private network." : " on loopback."));
    if (!engine && !providers.length) console.error("Health only. No apps or AI jobs enabled.");
    const machine = () => machineSnapshot({ slots, gpu, ip: snapshotIp, docker: !!engine,
      ...(portable && { portable: true }), models: [...models.keys()] });
    if (!session) {
      const result = await send(await pairingCode(signal), { action: "join", name, machine: machine() });
      const parsed = enrollment.safeParse(result);
      if (!parsed.success) throw new UserError("Invalid enrollment response.");
      session = parsed.data;
      writePrivateFile(path, JSON.stringify({ origin, session }) + "\n");
    }
    console.error(`Verify fingerprint ${session.fingerprint} in Devices before approving. Press Ctrl+C to leave.`);
    const relayUrl = new URL("/api/devices/relay", origin);
    const token = session.token;
    leases = new WorkerLeases({
      slots, engine, directApps, fingerprint: session.fingerprint, lanIp: flags.lan ? snapshotIp : undefined,
      relay: portable ? (data, active) => requestJson(relayUrl, data, { Authorization: "Bearer " + token },
        AbortSignal.any([active, AbortSignal.timeout(30_000)]),
        data.action === "restore" ? 24 * 1024 * 1024 : data.action === "next" ? 2 * 1024 * 1024 : 1024) : undefined,
    });
    let status = "";
    let failures = 0;
    while (!signal.aborted) {
      if (Date.now() >= nextCheck) {
        models = await discoverModels(providers, signal);
        nextCheck = Date.now() + 30_000;
      }
      const started = Date.now();
      let response: unknown;
      try {
        // The previous process may have died with unexpired assignments.
        // Retire its leases before this process receives any work.
        response = await send(session.token, resuming ? { action: "resume" }
          : { action: "poll", machine: machine(), reports: leases.reports() });
      } catch (error) {
        if (signal.aborted) break;
        if (error instanceof HttpError && (error.status === 401 || error.status === 403)) {
          rmSync(path, { force: true });
          session = undefined;
          throw new UserError("Membership expired or revoked. Pair again with a new code.");
        }
        if (error instanceof HttpError && error.status < 500 && ![408, 409, 429].includes(error.status)) throw error;
        if (!failures) console.error("Connection interrupted. Retrying while active leases expire.");
        await delay(Math.min(10_000, 1000 * 2 ** failures++), undefined, { signal });
        continue;
      }
      if (signal.aborted) break;
      if (resuming) {
        if (!z.object({ ok: z.literal(true) }).strict().safeParse(response).success) throw new UserError("Invalid resume response.");
        resuming = false;
        continue;
      }
      const current = leases.accept(response, started, models);
      if (current.status !== status || failures) console.error(`Device ${current.status}.`);
      status = current.status;
      failures = 0;
      if (status === "expired" || status === "revoked") {
        rmSync(path, { force: true });
        session = undefined;
        break;
      }
      await delay(current.pollAfterMs, undefined, { signal });
    }
  } finally {
    if (signal.aborted && session) await leases?.drain();
    await Promise.all([
      leases?.close(),
      session && send(session.token, { action: "leave" }).catch(() => {
        console.error("Could not signal departure. The dashboard will expire outstanding leases.");
      }),
    ]);
    engine?.dispose();
  }
}

async function joinCommand(raw: string, flags: JoinFlags) {
  const origin = dashboardOrigin(raw);
  const dir = join(dirname(configPath()), "devices");
  const path = join(dir, sha256(origin) + ".json");
  const controller = new AbortController();
  const stop = () => controller.abort();
  const signals: NodeJS.Signals[] = ["SIGHUP", "SIGINT", "SIGTERM", ...(process.platform === "win32" ? ["SIGBREAK" as const] : [])];
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || (process.platform !== "win32" && ((stat.mode & 0o077) || stat.uid !== process.getuid?.()))) {
      throw new UserError("Secure the devices directory so only your account can access it.");
    }
    await withSessionLock(path, async writable => {
      if (!writable) throw new UserError("Cannot lock device credentials. Check the config directory.");
      for (const signal of signals) process.on(signal, stop);
      await serve(origin, path, flags, controller.signal);
    });
  } catch (error) {
    if (controller.signal.aborted) return;
    if (error instanceof UserError) throw error;
    throw new UserError("Could not start or save this worker. Check the local device settings and config directory.");
  } finally {
    for (const signal of signals) process.off(signal, stop);
  }
}

export function createJoinCommand() {
  return new Command("join")
    .description("Pair this machine or resume its compute-only membership")
    .argument("<dashboard-origin>", "trusted HTTPS origin or loopback URL")
    .option("--name <name>", "display name when pairing (default hostname)")
    .option("--pair", "replace an existing local enrollment with a new code")
    .option("--allow-apps", "host nginx:alpine and traefik/whoami:v1.11.0 on Linux Docker with dashboard links and /data backups (cgroup v2)")
    .option("--docker-socket <path>", "use this local socket for --allow-apps, e.g. /Users/me/.colima/default/docker.sock")
    .option("--allow-image <image>", "also trust an exact, preloaded Docker Hub image:tag or digest (repeatable)",
      (image, images: string[] = []) => [...images, image])
    .option("--direct-apps", "use stateless previews on loopback without dashboard links or backups")
    .option("--lan", "expose stateless previews over HTTP on a private IPv4 interface (implies --direct-apps)")
    .option("--ollama <origin>", "share models from local Ollama, e.g. http://127.0.0.1:11434")
    .option("--openai <base-url>", "share a local OpenAI-compatible server, e.g. http://127.0.0.1:1234/v1")
    .option("--slots <count>", "maximum simultaneous jobs, 1–16 (default 1)")
    .addHelpText("after", "\nEnter the one-time code privately when prompted, or pipe it on standard input.\nRun the same command again to resume. Repeat capability flags each time.\nThe dashboard receives this machine's name, IP, capacity and enabled model names.")
    .action(joinCommand);
}
