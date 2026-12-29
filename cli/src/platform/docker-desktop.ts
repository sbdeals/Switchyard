import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkAgentBackup } from "../core/agent-containers.js";
import { STORE_SERVICE, STORE_VOLUME } from "../core/config.js";
import { downControlPlane } from "../core/control-plane.js";
import { desktopEngineName, docker, dockerInherit, dockerOk } from "../core/docker.js";
import { UserError } from "../core/errors.js";
import { ensureLocalIngress, removeLocalIngress } from "../core/local-ingress.js";
import { inspectPurgeResources } from "../core/purge.js";
import { type PublishedPort, serviceExists, waitServicesConverged } from "../core/swarm.js";
import { removeSwitchyardDataVolume } from "../core/switchyard-data.js";
import { randomSecret } from "../core/util.js";
import { ensureDesktopSwarm } from "./desktop-swarm.js";
import type { PlatformModule } from "./types.js";

/**
 * Docker Desktop (Windows/macOS) provisioner: a check-then-create
 * transcription of docs/getting-started.md Path B, which was hand-tested on
 * a real Windows 11 machine (macOS shares this path but is not yet verified
 * end-to-end). Despite the platform name, all it needs is a Docker socket
 * with Swarm support — on macOS, OrbStack and Colima qualify too (both run
 * `docker swarm init` in their VMs) and are auto-adopted by probeDocker()
 * in core/docker.ts. Two deliberate differences from Linux:
 *   - Dokploy publishes in ingress mode for Windows localhost forwarding.
 *     Colima forwards host ports but can hang on Swarm's ingress mesh.
 *   - No dnsrr: Docker Desktop's Linux VM kernel (WSL2 on Windows, LinuxKit
 *     on macOS) ships IPVS, so default VIP routing works. Verified on
 *     Windows; assumed on macOS.
 */

const DEFAULT_DOKPLOY_VERSION = "v0.32.0"; // Keep in sync with scripts/dokploy-up.sh.
const SECRETS = ["dokploy_postgres_password", "dokploy_auth_secret"] as const;

async function ensureSecrets(): Promise<void> {
  for (const name of SECRETS) {
    if (await dockerOk(["secret", "inspect", name])) continue;
    const res = await docker(["secret", "create", name, "-"], { input: randomSecret() });
    if (res.code !== 0) throw new UserError(`Creating secret ${name} failed:\n${res.stderr.trim()}`);
  }
}

/**
 * Swarm rejects tasks whose bind source is missing, and /etc/dokploy lives
 * inside the engine's Linux VM — pre-create it with a throwaway
 * container (the -v flag auto-creates the path).
 */
async function ensureEtcDokploy(engine: string, log: (m: string) => void): Promise<void> {
  log(`Preparing /etc/dokploy inside the ${engine} VM ...`);
  const code = await dockerInherit([
    "run",
    "--rm",
    "-v",
    "/etc/dokploy:/mnt/dokploy",
    "alpine",
    "sh",
    "-c",
    "chmod 777 /mnt/dokploy",
  ]);
  if (code !== 0) throw new UserError(`Could not pre-create /etc/dokploy inside the ${engine} VM.`);
}

/** Runs in the database's container. Dokploy also leaves out the line end that a secret can have. */
const SET_DATABASE_PASSWORD = `pw=$(tr -d '\\r\\n' </run/secrets/dokploy_postgres_password) && [ "$pw" ] || exit 1
for i in $(seq 60); do
  echo "ALTER USER dokploy WITH PASSWORD :'pw'" | psql -q -v ON_ERROR_STOP=1 -v pw="$pw" -U dokploy -d dokploy && exit
  sleep 1
done
exit 1`;

/**
 * A database from an earlier install only accepts the password it had then. Give
 * it the one that Dokploy gets now, as Dokploy's own installer does on Linux.
 */
async function setDatabasePassword(log: (m: string) => void): Promise<void> {
  log("Waiting for Dokploy's database, then setting its password ...");
  await waitServicesConverged(["dokploy-postgres"], 600_000);
  const { stdout } = await docker(["ps", "-q", "--filter", "label=com.docker.swarm.service.name=dokploy-postgres"]);
  const [container = ""] = stdout.trim().split(/\r?\n/);
  const res = await docker(["exec", "-i", container, "sh", "-c", SET_DATABASE_PASSWORD], { keepInputOpen: true });
  if (res.code !== 0) log(`Couldn't set it, so Dokploy may not start. ${res.stderr.trim().split("\n").at(-1)}`);
}

// Read the desired ports, since the runtime endpoint can lag a detached
// update. A failed read must never be mistaken for a closed port.
async function configuredDokployPorts() {
  const result = await docker(["service", "inspect", "dokploy", "--format",
    "{{if .Spec.EndpointSpec}}{{json .Spec.EndpointSpec.Ports}}{{else}}null{{end}}"]);
  try {
    if (result.code === 0) {
      const ports: PublishedPort[] | null = JSON.parse(result.stdout);
      if (ports === null) return [];
      if (Array.isArray(ports) && ports.every(p => p && Number.isInteger(p.TargetPort))) {
        return ports.filter(p => p.TargetPort === 3000 && (p.Protocol ?? "tcp") === "tcp");
      }
    }
  } catch { /* Treat an invalid response as a failed inspection. */ }
  throw new UserError("Could not verify Dokploy's published ports on Colima. Check the Docker context and try again.");
}

export async function migrateColimaPort(port: number, log: (m: string) => void) {
  const bindings = await configuredDokployPorts();
  if (!bindings.some(p => p.PublishMode === "ingress")) return; // Already host mode or intentionally closed.
  // --publish-rm matches by target, protocol and mode, not published port.
  if (bindings.length !== 1 || bindings[0]?.PublishedPort !== port) {
    throw new UserError("Dokploy's published ports changed or multiple ports target 3000. Check the service settings before switching Colima to host mode.");
  }
  log(`Switching Dokploy on :${port} to host mode for Colima ...`);
  const update = async (...remove: string[]) => {
    const result = await docker(["service", "update", "--detach", ...remove,
      "--publish-add", `mode=host,published=${port},target=3000`, "dokploy"]);
    if (result.code !== 0) throw new UserError(`Could not switch Dokploy on :${port} to host mode for Colima. Check Docker's port settings and retry.`);
    return configuredDokployPorts();
  };
  let after = await update("--publish-rm", "mode=ingress,target=3000");
  // Some Docker versions skip adding a port that was already published.
  if (!after.length) after = await update();
  if (after.length !== 1 || after[0]?.PublishMode !== "host" || after[0].PublishedPort !== port) {
    throw new UserError(`Docker did not publish Dokploy on :${port} in host mode. Check the service settings on Colima.`);
  }
}

async function createServices(dokployPort: number, oldDatabase: boolean, colima: boolean, log: (m: string) => void): Promise<void> {
  if (!(await serviceExists("dokploy-postgres"))) {
    log("Creating service dokploy-postgres ...");
    const code = await dockerInherit([
      "service", "create", "--detach", "--name", "dokploy-postgres",
      "--constraint", "node.role==manager",
      "--network", "dokploy-network",
      "--secret", "dokploy_postgres_password",
      "--env", "POSTGRES_USER=dokploy",
      "--env", "POSTGRES_DB=dokploy",
      "--env", "POSTGRES_PASSWORD_FILE=/run/secrets/dokploy_postgres_password",
      "--mount", "type=volume,source=dokploy-postgres,target=/var/lib/postgresql/data",
      "postgres:16",
    ]);
    if (code !== 0) throw new UserError("Creating dokploy-postgres failed.");
  }
  if (oldDatabase) await setDatabasePassword(log);

  if (!(await serviceExists("dokploy-redis"))) {
    log("Creating service dokploy-redis ...");
    const code = await dockerInherit([
      "service", "create", "--detach", "--name", "dokploy-redis",
      "--constraint", "node.role==manager",
      "--network", "dokploy-network",
      "--mount", "type=volume,source=dokploy-redis,target=/data",
      "redis:7",
    ]);
    if (code !== 0) throw new UserError("Creating dokploy-redis failed.");
  }

  const publishMode = colima ? "host" : "ingress";
  if (!(await serviceExists("dokploy"))) {
    const addrRes = await docker(["node", "inspect", "self", "--format", "{{ .Status.Addr }}"]);
    if (addrRes.code !== 0) throw new UserError(`docker node inspect self failed:\n${addrRes.stderr.trim()}`);
    const advertiseAddr = addrRes.stdout.trim();
    const version = process.env.DOKPLOY_VERSION || DEFAULT_DOKPLOY_VERSION;
    log(`Creating service dokploy (published on :${dokployPort}, ${publishMode} mode) ...`);
    const code = await dockerInherit([
      "service", "create", "--detach", "--name", "dokploy",
      "--replicas", "1",
      "--constraint", "node.role==manager",
      "--network", "dokploy-network",
      "--secret", "dokploy_postgres_password",
      "--secret", "dokploy_auth_secret",
      "--env", `ADVERTISE_ADDR=${advertiseAddr}`,
      "--env", "POSTGRES_PASSWORD_FILE=/run/secrets/dokploy_postgres_password",
      "--env", "BETTER_AUTH_SECRET_FILE=/run/secrets/dokploy_auth_secret",
      "--mount", "type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock",
      "--mount", "type=bind,source=/etc/dokploy,target=/etc/dokploy",
      "--mount", "type=volume,source=dokploy,target=/root/.docker",
      "--publish", `mode=${publishMode},published=${dokployPort},target=3000`,
      `dokploy/dokploy:${version}`,
    ]);
    if (code !== 0) throw new UserError("Creating the dokploy service failed.");
  } else if (publishMode === "host") {
    await migrateColimaPort(dokployPort, log);
  }
}

/**
 * Provision the Switchyard-owned metrics Postgres. On Docker Desktop the
 * Linux VM kernel (WSL2 on Windows, LinuxKit on macOS) ships IPVS, so default
 * VIP routing works — no dnsrr needed (unlike the Linux script); verified on
 * Windows, assumed on macOS. Idempotent: skips when the service already exists.
 */
async function ensureMetricsStore(storePassword: string, log: (m: string) => void): Promise<void> {
  if (await serviceExists(STORE_SERVICE)) return;
  log(`Creating service ${STORE_SERVICE} (metrics store) ...`);
  const dir = await mkdtemp(join(tmpdir(), "switchyard-store-"));
  try {
    const envFile = join(dir, "env");
    // Docker reads name-only env-file entries from its client environment.
    // Keeping the value out of the line-based file also preserves newlines.
    await writeFile(envFile, "POSTGRES_PASSWORD\n", { mode: 0o600, flag: "wx" });
    const code = await dockerInherit([
      "service", "create", "--detach", "--name", STORE_SERVICE,
      "--constraint", "node.role==manager",
      "--network", "dokploy-network",
      "--env", "POSTGRES_USER=switchyard",
      "--env", "POSTGRES_DB=switchyard",
      "--env-file", envFile,
      "--mount", `type=volume,source=${STORE_VOLUME},target=/var/lib/postgresql/data`,
      "postgres:16",
    ], { env: { ...process.env, POSTGRES_PASSWORD: storePassword } });
    if (code !== 0) throw new UserError(`Creating ${STORE_SERVICE} failed.`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export const dockerDesktopPlatform: PlatformModule = {
  name: "docker-desktop",

  async ensureDokploy(cfg, opts, log) {
    await ensureDesktopSwarm(log, { swarm: opts.swarm });
    await checkAgentBackup("start");

    // After `down`, Dokploy's secrets are still here. If they're gone, stored
    // variables can't be read any more, so ask before installing over the data.
    const oldDatabase = !(await serviceExists("dokploy")) && (await dockerOk(["volume", "inspect", "dokploy-postgres"]));
    if (oldDatabase && !opts.force && !(await dockerOk(["secret", "inspect", "dokploy_postgres_password"]))) {
      throw new UserError(
        "Found Dokploy's data from an earlier install (the dokploy-postgres volume), but the database's password is gone.\n" +
          "`switchyard up --force` gives the database a new one. Your account, projects and settings are kept. " +
          'If variables then look like "enc:v1:...", enter them again.\n' +
          "To delete the data and start fresh: `switchyard down --purge`, then `switchyard up`.",
      );
    }

    const engine = await desktopEngineName();
    await ensureSecrets();
    await ensureEtcDokploy(engine, log);
    await createServices(cfg.dokployPort, oldDatabase, engine === "Colima", log);

    log("Waiting for services to converge (first image pulls take a while) ...");
    // We create Redis for older releases, but Dokploy v0.32.0+ removes it on startup.
    const ok = await waitServicesConverged(["dokploy-postgres", "dokploy"], 600_000, (pending) =>
      log(`  still converging: ${pending.join(", ")}`),
    );
    if (!ok) {
      await dockerInherit(["service", "ps", "dokploy", "--no-trunc"]);
      throw new UserError(
        "Services did not converge in time — see the task list above.\n" +
          "A *Rejected* dokploy task with a bind-mount error means /etc/dokploy is missing in the VM; re-run `switchyard up`.",
      );
    }

    if (!cfg.skipTraefik) {
      log("The skipTraefik setting for public domains only applies to Linux servers.");
    }
    if (!cfg.localIngress) {
      log("Local app links are off. Run `switchyard local-ingress up` to enable .localhost links over HTTP.");
    }

    if (cfg.store && cfg.storePassword) {
      await ensureMetricsStore(cfg.storePassword, log);
      const ok = await waitServicesConverged([STORE_SERVICE], 300_000, (pending) =>
        log(`  still converging: ${pending.join(", ")}`),
      );
      if (!ok) throw new UserError(`${STORE_SERVICE} did not converge in time.`);
    }
  },

  async localIngress(action, cfg, log) {
    if (action === "up") {
      const result = await ensureLocalIngress(cfg, log);
      if (result === "unchanged") log("Local ingress already running (unchanged).");
      log(`Open .localhost app links on this computer over HTTP on port ${cfg.localIngressHttpPort}.`);
    } else {
      await removeLocalIngress(log);
    }
  },

  async downDokploy(opts, log) {
    await downControlPlane(opts.purge, log);
    if (opts.purge) {
      // Verify the purge actually removed control-plane data (C-P1-2).
      const result = await inspectPurgeResources();
      if (result.error) throw new UserError(result.error);
    }
    await removeSwitchyardDataVolume(opts.purge, log);
  },
};
