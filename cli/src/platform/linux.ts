import { chmodSync, existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { docker, localDockerScriptEnv, run, runInherit } from "../core/docker.js";
import { UserError } from "../core/errors.js";
import { servicePublishedPort } from "../core/swarm.js";
import { removeSwitchyardDataVolume } from "../core/switchyard-data.js";
import type { PlatformModule } from "./types.js";

export function isRoot(): boolean {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

/**
 * The host's advertise IP, via the shared bash detection (keeps IP logic in
 * scripts/*.sh, per the Linux-behavior-in-scripts rule). Returns "" when it
 * can't be determined. No root needed — host-ip.sh only reads.
 */
export async function detectHostIp(): Promise<string> {
  const script = join(bundledScriptsDir(), "host-ip.sh");
  const res = await run("bash", [script]);
  return res.code === 0 ? res.stdout.trim() : "";
}

/**
 * The launch scripts ship inside the npm package (cli/scripts, copied at pack
 * time); in a repo checkout they live at the repo root. dist/cli.js resolves:
 *   <pkg>/dist/../scripts        published package
 *   <pkg>/dist/../../scripts     repo checkout (cli/dist -> repo/scripts)
 */
export function bundledScriptsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, "..", "scripts"), join(here, "..", "..", "scripts")]) {
    if (existsSync(join(candidate, "dokploy-up.sh"))) {
      // Packages built on Windows ship without exec bits; the scripts
      // exec/source each other, so restore them (best-effort).
      try {
        for (const name of readdirSync(candidate)) {
          if (name.endsWith(".sh")) chmodSync(join(candidate, name), 0o755);
        }
      } catch {
        /* read-only installs still work: everything is invoked via bash */
      }
      return candidate;
    }
  }
  throw new UserError(
    "Could not locate the bundled launch scripts (dokploy-up.sh) — the package looks corrupted.",
  );
}

/** The scripts end with 130 after Ctrl+C. With sudo, only they may get it. */
function ended(code: number): number {
  if (code === 130) throw new UserError("Stopped with Ctrl+C. Run the command again to go on.");
  return code;
}

/** Run `bash script` as root, keeping secret values out of sudo's argv. */
export async function runScript(
  script: string,
  envPairs: string[],
  scriptArgs: string[] = [],
  secretEnv: Record<string, string> = {},
): Promise<number> {
  if (isRoot()) {
    const env = { ...process.env, ...secretEnv };
    for (const pair of envPairs) {
      const idx = pair.indexOf("=");
      env[pair.slice(0, idx)] = pair.slice(idx + 1);
    }
    return ended(await runInherit("bash", [script, ...scriptArgs], { env }));
  }
  if (Object.keys(secretEnv).length === 0) {
    return ended(await runInherit("sudo", [...envPairs, "bash", script, ...scriptArgs]));
  }
  // sudo may reset the environment. The script reads a private shell env file
  // instead; single-quoted values preserve whitespace and shell metacharacters.
  const dir = await mkdtemp(join(tmpdir(), "switchyard-env-"));
  try {
    const file = join(dir, "env");
    const contents = Object.entries(secretEnv)
      .map(([key, value]) => `${key}='${value.replaceAll("'", "'\\''")}'\n`)
      .join("");
    await writeFile(file, contents, { mode: 0o600, flag: "wx" });
    return ended(await runInherit("sudo", [...envPairs, `SWITCHYARD_ENV_FILE=${file}`, "bash", script, ...scriptArgs]));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export const linuxPlatform: PlatformModule = {
  name: "linux",

  async ensureDokploy(cfg, opts, log) {
    const script = join(bundledScriptsDir(), "dokploy-up.sh");
    // NB: no DOKPLOY_PORT here — the upstream installer always lands on 3000
    // and the script's own health wait must poll 3000; we re-publish onto the
    // configured port right after (and the CLI polls the final port itself).
    // The CLI configures logs after Dokploy is ready and persists the selected
    // source for the dashboard; standalone scripts still converge by default.
    const envPairs: string[] = ["SWITCHYARD_HTTP_LOGS=0"];
    if (opts.force) envPairs.push("FORCE=1");
    if (cfg.skipTraefik) envPairs.push("SWITCHYARD_SKIP_TRAEFIK=1");
    // Documented knobs pass straight through when set in the environment.
    for (const key of ["ADVERTISE_ADDR", "DOKPLOY_VERSION"]) {
      const val = process.env[key];
      if (val) envPairs.push(`${key}=${val}`);
    }

    log(`Launching the Dokploy stack via ${script} ...`);
    const code = await runScript(script, envPairs);
    if (code !== 0) {
      throw new UserError(
        "The Dokploy launcher failed (see output above)." +
          (opts.force ? "" : "\nIf it refused over a leftover dokploy-postgres volume, `switchyard up --force` installs Dokploy again. " +
          "It keeps your projects, settings and stored data, but you then have to deploy every app and database again. " +
          "`switchyard down --purge` deletes Dokploy's data for a fresh start."),
      );
    }

    // The upstream installer always publishes host-mode 3000; converge on the
    // configured port when it differs. A Dokploy without a port stays that way
    // unless `--dokploy-port` was given: somebody may have closed it on purpose.
    const current = await servicePublishedPort("dokploy");
    if (current ? current.PublishedPort !== cfg.dokployPort : opts.openPort) {
      log(`Re-publishing Dokploy on port ${cfg.dokployPort} ...`);
      const update = async (...args: string[]) => {
        const res = await docker(["service", "update", ...args, "dokploy"]);
        if (res.code !== 0) {
          throw new UserError(`Failed to re-publish dokploy on port ${cfg.dokployPort}:\n${res.stderr.trim()}`);
        }
      };
      const add = ["--publish-add", `mode=host,published=${cfg.dokployPort},target=3000`];
      // Docker only removes a published port when the mode matches too.
      await update("--publish-rm", "mode=host,target=3000", "--publish-rm", "mode=ingress,target=3000", ...add);
      // And it doesn't add a port that was in the settings already.
      if (!(await servicePublishedPort("dokploy"))) await update(...add);
    }

    if (cfg.skipTraefik) {
      // Dokploy's installer always creates it.
      await docker(["rm", "-f", "dokploy-traefik"]);
    }

    // Observability persistence: provision the switchyard-metrics Postgres.
    // Infra lives in the bash script (dnsrr, dokploy-network); idempotent.
    if (cfg.store && cfg.storePassword) {
      const storeScript = join(bundledScriptsDir(), "switchyard-store-up.sh");
      log(`Provisioning the metrics store via ${storeScript} ...`);
      const code = await runScript(storeScript, [], [], { SWITCHYARD_METRICS_PASSWORD: cfg.storePassword });
      if (code !== 0) throw new UserError("switchyard-store-up.sh failed (see output above).");
    }
  },

  async localIngress(action, cfg, log) {
    const engine = await localDockerScriptEnv();
    const script = join(bundledScriptsDir(), "local-ingress.sh");
    if (action === "up") {
      // Honor the exposure model: 127.0.0.1 by default, all interfaces only
      // when the stack is explicitly exposed. TRAEFIK_IMAGE passes through.
      const envPairs = [...engine, `BIND_ADDR=${cfg.expose ? "0.0.0.0" : "127.0.0.1"}`, "SWITCHYARD_HTTP_LOGS=0"];
      if (process.env.TRAEFIK_IMAGE) envPairs.push(`TRAEFIK_IMAGE=${process.env.TRAEFIK_IMAGE}`);
      log(`Starting local ingress via ${script} ...`);
      const code = await runScript(script, envPairs, [
        "up",
        String(cfg.localIngressHttpPort),
        String(cfg.localIngressHttpsPort),
      ]);
      if (code !== 0) throw new UserError("local-ingress.sh up failed (see output above).");
    } else {
      log(`Stopping local ingress via ${script} ...`);
      const code = await runScript(script, engine, ["down"]);
      if (code !== 0) throw new UserError("local-ingress.sh down failed (see output above).");
    }
  },

  async downDokploy(opts, log) {
    const script = join(bundledScriptsDir(), "dokploy-down.sh");
    log(`Stopping the Dokploy stack via ${script} ...`);
    // `switchyard down` has already explained what this means and asked.
    const code = await runScript(script, ["SWITCHYARD_CONFIRMED=1"], opts.purge ? ["--purge"] : []);
    if (code !== 0) throw new UserError("dokploy-down.sh failed (see output above).");
    await removeSwitchyardDataVolume(opts.purge, log);
  },
};
