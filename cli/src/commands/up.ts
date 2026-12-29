import { isPrivateIpv4 } from "../../../dashboard/src/lib/auto-domains.js";
import { checkAgentBackup } from "../core/agent-containers.js";
import type { LoadedConfig, SwitchyardConfig } from "../core/config.js";
import { assertHostConfigWritable, assertLocalDokployEndpoint, DATABASE_VOLUMES, hostConfigPath, loadHostConfig, saveConfig } from "../core/config.js";
import { docker, dockerOk, probeDocker, run, withDesktopDockerContext } from "../core/docker.js";
import { DokployAuthError, hasNoAdmin, replaceWeakPassword, signInProbe, signUp, waitHttpReady } from "../core/dokploy-api.js";
import { UserError } from "../core/errors.js";
import { refreshHostIp, setHostIp } from "../core/host-ip.js";
import { ensureHttpLogs, staysUp } from "../core/http-logs.js";
import { nextFreePort, portFree } from "../core/ports.js";
import { askConfirm, askPassword, askText, p, pc } from "../core/prompts.js";
import { repairComposeStacks } from "../core/repair.js";
import { serviceExists, servicePublishedPort } from "../core/swarm.js";
import {
  CONTAINER_NAME,
  ensureSwitchyard,
  oldDashboardNote,
  waitSwitchyardHealthy,
} from "../core/switchyard-container.js";
import { EMAIL_HINT, generatePassword, isStrongPassword, isValidEmail, PASSWORD_RULE, randomSecret } from "../core/util.js";
import { detectHostIp, isRoot } from "../platform/linux.js";
import { ensureDesktopSwarm } from "../platform/desktop-swarm.js";
import { platformFor } from "../platform/index.js";
import { CLI_VERSION, VIA_NPX } from "../version.js";
import { agentVersion } from "./agent.js";

export interface UpFlags {
  dokployPort?: number;
  dashboardPort?: number;
  hostIp?: string;
  expose?: boolean;
  skipTraefik?: boolean;
  httpLogs?: boolean;
  tag?: string;
  email?: string;
  password?: string;
  adminName?: string;
  headless?: boolean;
  /** commander maps --no-claude to claude:false */
  claude?: boolean;
  force?: boolean;
  yes?: boolean;
}

const log = (msg: string): void => p.log.step(msg);
const info = (msg: string): void => p.log.info(msg);
const warn = (msg: string): void => p.log.warn(msg);
const ok = (msg: string): void => p.log.success(msg);

export async function upCommand(flags: UpFlags): Promise<void> {
  const interactive = !flags.headless && process.stdin.isTTY === true && process.stdout.isTTY === true;
  p.intro(pc.bold(`switchyard v${CLI_VERSION}`));
  if (!interactive && !flags.headless) {
    info("No TTY detected — running headless.");
  }

  assertHostConfigWritable(hostConfigPath());
  const loaded = loadHostConfig();
  const cfg = loaded.config;
  const { adminEmail, adminPassword, dokployKey } = cfg;
  const previousAdmin = (flags.email || flags.password) && (adminEmail || adminPassword)
    ? { adminEmail, adminPassword, dokployKey } : undefined;
  overlayFlags(cfg, flags);

  // Seed the dashboard's session-signing secret once (CSPRNG). Persisted so the
  // config-hash stays stable across re-runs — regenerating it would log users
  // out and force a container recreate on every `up`.
  if (!cfg.sessionSecret) cfg.sessionSecret = randomSecret();

  // The dashboard now requires a Dokploy login, but exposing it is still a real
  // decision — a login gate is not TLS, and the first account can do everything.
  if (cfg.expose) {
    warn("--expose publishes the dashboard on ALL interfaces. It requires a Dokploy login, but there's no TLS, and someone who gets hold of the first account can do everything on this server — only expose it on a trusted network or behind an HTTPS proxy.");
    if (interactive && !flags.yes) {
      if (!(await askConfirm({ message: "Expose the dashboard anyway?", initialValue: false }))) {
        cfg.expose = false;
        info("Keeping the dashboard on 127.0.0.1.");
      }
    } else if (!flags.yes) {
      throw new UserError("--expose in headless mode requires --yes to confirm.");
    }
  }

  // ---- prerequisites ---------------------------------------------------
  // Any Docker engine with Swarm support works. On macOS that includes
  // OrbStack and Colima, not just Docker Desktop — probeDocker() adopts
  // whichever daemon answers (see core/docker.ts).
  const probe = await probeDocker();
  const avail = probe.availability;
  if (probe.engine) info(`Using the ${probe.engine} Docker engine.`);
  if (avail === "no-cli") {
    throw new UserError(
      cfg.platform === "linux"
        ? "Docker CLI not found. Install Docker first (curl -fsSL https://get.docker.com | sh) — or use the repo's install.sh, which does it for you."
        : probe.hint
          ? `Docker CLI not found.\n${probe.hint}`
          : process.platform === "darwin"
            ? "Docker CLI not found. Install any Swarm-capable engine — Docker Desktop (https://docs.docker.com/desktop/), OrbStack (https://orbstack.dev), or Colima (https://github.com/abiosoft/colima) — and re-run."
            : "Docker CLI not found. Install Docker Desktop (https://docs.docker.com/desktop/) and re-run.",
    );
  }
  if (avail === "no-daemon") {
    if (probe.hint && cfg.platform === "linux") throw new UserError(probe.hint);
    if (cfg.platform === "docker-desktop") {
      throw new UserError(
        probe.hint
          ? `Docker isn't running.\n${probe.hint}`
          : process.platform === "darwin"
            ? "Docker isn't running. Start your engine (Docker Desktop, OrbStack, or `colima start`), wait for it to settle, and re-run `switchyard up`."
            : "Docker isn't running. Start Docker Desktop, wait for it to settle, and re-run `switchyard up`.",
      );
    }
    if (!isRoot()) {
      throw new UserError(
        "Run with sudo: needs to start the Docker daemon. Check `systemctl status docker` first.",
      );
    }
    warn("Docker daemon not running — the launcher will start it.");
  }
  const start = () => converge(loaded, flags, interactive, avail === "ok", previousAdmin);
  return cfg.platform === "docker-desktop" ? withDesktopDockerContext(start) : start();
}

async function converge(
  loaded: LoadedConfig,
  flags: UpFlags,
  interactive: boolean,
  daemonUp: boolean,
  previousAdmin?: Pick<SwitchyardConfig, "adminEmail" | "adminPassword" | "dokployKey">,
): Promise<void> {
  const cfg = loaded.config;
  const platform = platformFor(cfg.platform);
  const recovery = process.env.SWITCHYARD_RECOVERY === "1";
  // An unavailable manager looks like missing services. Don't change ports or credentials on that basis.
  const swarm = cfg.platform === "docker-desktop" ? await ensureDesktopSwarm(log, { preflight: true }) : undefined;

  // ---- adopt existing installs / catch port conflicts early -------------
  let dokployExists = false;
  if (daemonUp) {
    if (cfg.platform === "linux") await checkAgentBackup("start");
    dokployExists = await serviceExists("dokploy");
    if (dokployExists) {
      const pub = await servicePublishedPort("dokploy");
      if (pub?.PublishedPort !== cfg.dokployPort) {
        if (flags.dokployPort !== undefined && cfg.platform === "linux") {
          if (!(await portFree(cfg.dokployPort))) {
            cfg.dokployPort = await resolveBusyPort("Dokploy", cfg.dokployPort, "--dokploy-port", interactive, cfg.dashboardPort);
          }
          info(`${pub ? `Moving Dokploy from port ${pub.PublishedPort} to` : "Opening Dokploy's port"} ${cfg.dokployPort}. It restarts once.`);
        } else if (pub) {
          if (flags.dokployPort !== undefined) {
            warn(
              `Existing install publishes Dokploy on :${pub.PublishedPort}; ignoring --dokploy-port ${flags.dokployPort}. ` +
                `(Tear down with \`switchyard down\` to change it.)`,
            );
          } else {
            info(`Existing Dokploy install found — adopting its published port :${pub.PublishedPort}.`);
          }
          cfg.dokployPort = pub.PublishedPort;
        }
      }
    } else {
      if (cfg.platform === "linux") await assertInstallerPortsFree(cfg);
      if (!(await portFree(cfg.dokployPort))) {
        cfg.dokployPort = await resolveBusyPort("Dokploy", cfg.dokployPort, "--dokploy-port", interactive, cfg.dashboardPort);
      }
    }

    const switchyardExists = await dockerOk(["container", "inspect", CONTAINER_NAME]);
    if (cfg.dashboardPort === cfg.dokployPort || (!switchyardExists && !(await portFree(cfg.dashboardPort)))) {
      cfg.dashboardPort = await resolveBusyPort("the dashboard", cfg.dashboardPort, "--dashboard-port", interactive, cfg.dokployPort);
    }
  }

  // ---- fresh install: settle the admin identity before the long wait ----
  // Adopting an existing service or resolving a conflict can change the port.
  assertLocalDokployEndpoint(cfg);
  // With data from before there can be an account, with a weaker password than Dokploy accepts now.
  const oldData = await Promise.all(DATABASE_VOLUMES.map((name) => dockerOk(["volume", "inspect", name])));
  const newDokploy = daemonUp && !dokployExists && !oldData.includes(true);
  if (flags.email && !isValidEmail(flags.email)) throw new UserError(`${EMAIL_HINT}, not ${flags.email}.`);
  if (newDokploy && flags.password && !isStrongPassword(flags.password)) {
    throw new UserError(`Dokploy won't accept this password. Use ${PASSWORD_RULE}.`);
  }
  if (!cfg.adminEmail || !cfg.adminPassword) {
    // Ask before the install: it takes minutes, and nobody may be there when it ends.
    if (interactive && !dokployExists) {
      info(newDokploy
        ? "Choose the admin account for your new Dokploy install (Switchyard signs in with it)."
        : daemonUp
          ? "Dokploy's data from an earlier install is still here. Enter the admin account that you had (Switchyard signs in with it)."
          : "Docker is off, so Switchyard can't see yet whether Dokploy is already installed. If it is, enter its admin account. If not, choose one now (Switchyard signs in with it).");
      cfg.adminEmail ||= await askText({
        message: "Admin email",
        placeholder: "you@example.com",
        validate: (v) => (isValidEmail(v) ? undefined : EMAIL_HINT),
      });
      if (!cfg.adminPassword) {
        const pw = await askPassword({
          message: newDokploy ? "Admin password (leave blank to generate one)" : "Admin password",
          validate: (v) =>
            (newDokploy && v.length === 0) || isStrongPassword(v) || (!newDokploy && v.length >= 8)
              ? undefined
              : `Use ${PASSWORD_RULE}${newDokploy ? " (or leave it blank)" : ""}`,
        });
        cfg.adminPassword = pw || generatePassword();
        if (!pw) info(`Generated admin password: ${pc.bold(cfg.adminPassword)} (also stored in the config file)`);
      }
    } else if (!interactive) {
      if (!cfg.adminEmail) cfg.adminEmail = "admin@switchyard.local";
      if (!cfg.adminPassword) {
        cfg.adminPassword = generatePassword();
        info(`Generated admin credentials: ${cfg.adminEmail} / ${cfg.adminPassword} (stored in the config file)`);
      }
    }
    // interactive + existing install: prompt after Dokploy is reachable.
  }

  // Metrics store: generate a durable CSPRNG password once (persisted like the
  // admin password). Its value feeds SWITCHYARD_STORE_URL on the container and
  // is folded into the config-hash, so a stable password keeps `up` idempotent.
  if (cfg.store && !cfg.storePassword) {
    cfg.storePassword = randomSecret();
    info("Generated a metrics-store password (stored in the config file).");
  }

  // Keep the stored pair together until sign-in or registration succeeds.
  saveConfig({ ...cfg, ...previousAdmin }, loaded.path);
  info(`Config: ${loaded.path}`);

  // ---- Dokploy ----------------------------------------------------------
  await platform.ensureDokploy(cfg, { force: !!flags.force, openPort: flags.dokployPort !== undefined, swarm }, log);

  // Somebody may have closed the port on purpose. Then waiting only helps if another program passes it on.
  if (!(await servicePublishedPort("dokploy")) && (await portFree(cfg.dokployPort))) {
    throw new UserError("Dokploy's port is closed, and `switchyard up` needs it. " + (cfg.platform === "linux"
      ? `\`switchyard up --dokploy-port ${cfg.dokployPort}\` opens it and goes on. To close it again afterwards: \`docker service update --publish-rm mode=host,target=3000 dokploy\`.`
      : "Run `switchyard down`, then `switchyard up`."));
  }
  const base = `http://localhost:${cfg.dokployPort}`;
  const spin = p.spinner();
  spin.start(`Waiting for Dokploy at ${base}`);
  const ready = await waitHttpReady(base, 5 * 60_000);
  spin.stop(ready ? `Dokploy is answering at ${base}` : `Dokploy did not answer at ${base}`);
  if (!ready) {
    throw new UserError(
      `Dokploy did not serve HTTP on ${base} within 5 minutes.\nInspect it with: docker service ps dokploy --no-trunc && docker service logs dokploy`,
    );
  }

  // ---- admin account -----------------------------------------------------
  const signIn = await ensureAdmin(cfg, base, interactive, loaded.path, !!flags.password, !!previousAdmin);
  saveConfig(cfg, loaded.path);

  // ---- self-heal after Docker Desktop VM resets ---------------------------
  // The Desktop VM's root filesystem (and /etc/dokploy with it) doesn't
  // survive VM recreation; previously-deployed stacks come back with their
  // containers gone or wedged on missing bind sources. Detect and redeploy
  // them — never fatal, and a no-op when everything is running.
  if (recovery) {
    info("Recovery mode skips automatic Compose repairs, HTTP log setup and local ingress setup.");
  } else if (cfg.platform === "docker-desktop" && signIn !== "two-factor") {
    try {
      const repair = await repairComposeStacks(cfg, log, loaded.path);
      if (repair.repaired.length > 0) {
        ok(`Re-deployed ${repair.repaired.length} stack(s) broken by an engine reset: ${repair.repaired.join(", ")}.`);
      }
      for (const failure of repair.failures) warn(`Stack repair: ${failure}`);
    } catch (e) {
      warn(`Stack repair skipped: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ---- auto-URL: detect the host IP so app deploys get a public URL --------
  // Refresh automatic values every run (ephemeral cloud IPs change on boot).
  // The container hash includes only the resulting IP, not detection metadata.
  const hostIp = await refreshHostIp(cfg, detectHostIp);
  if (hostIp.changed) {
    info(hostIp.previousIp
      ? `Server IP changed (${hostIp.previousIp} -> ${hostIp.currentIp}). Update existing auto URLs in the dashboard's Networking or Overview tab. ` +
        `If you set ${hostIp.previousIp} yourself, \`switchyard config set hostIp ${hostIp.previousIp}\` brings it back.`
      : isPrivateIpv4(hostIp.currentIp)
        ? `Auto-URL enabled — app deploys get a URL on the public address that Dokploy knows, or on ${hostIp.currentIp} if it knows none.`
        : `Auto-URL enabled — app deploys get a URL on ${hostIp.currentIp}.`);
  } else if (hostIp.ignoredIp) {
    info(`Only the private address ${hostIp.ignoredIp} was found, so app URLs keep using ${hostIp.currentIp}. If that's not right any more, run \`switchyard config set hostIp <ip>\`. ` +
      "A private address has to be set in Dokploy too: Web Server, Server, Update Server IP.");
  } else if (hostIp.detectionFailed) {
    warn(cfg.hostIp
      ? `Could not detect a host IP — keeping the last detected address ${cfg.hostIp}. Re-run \`switchyard up\` once networking is ready.`
      : "Could not detect a host IP — app deploys won't get an automatic URL. Set one with `switchyard config set hostIp <ip>`.");
  }
  if (!recovery) await ensureHttpLogs(cfg, info).catch((e) => warn(e instanceof Error ? e.message : String(e)));
  saveConfig(cfg, loaded.path);

  // ---- Switchyard container ----------------------------------------------
  const result = await ensureSwitchyard(cfg, CLI_VERSION, log);
  ok(
    result === "unchanged"
      ? "Switchyard container already up to date."
      : `Switchyard container ${result}.`,
  );

  const spin2 = p.spinner();
  spin2.start("Waiting for the dashboard to become healthy");
  const health = await waitSwitchyardHealthy(cfg.dashboardPort);
  spin2.stop(health.deep ? "Dashboard is healthy (Dokploy reachable end to end)" : "Dashboard health check incomplete");
  if (!health.shallow) {
    throw new UserError(
      `The Switchyard container did not answer on http://127.0.0.1:${cfg.dashboardPort}/api/health.\nCheck: docker logs ${CONTAINER_NAME}`,
    );
  }
  const oldDashboard = oldDashboardNote(cfg, health.version, CLI_VERSION);
  if (oldDashboard) warn(oldDashboard);
  if (health.needsOwner) {
    warn("Finish two-step sign-in in the dashboard as the owner to restore background access.");
  } else if (!health.deep) {
    const err = health.deepError ?? "unknown error";
    const remedy = /origin/i.test(err)
      ? `Dokploy rejected the request origin. The container presents http://localhost:${cfg.dokployPort} — if you changed Dokploy's port or domain, re-run \`switchyard up\` so it converges.`
      : /\((429|5\d\d)\)/.test(err)
        ? "Dokploy is busy or had an error. Wait a minute, then run `switchyard up` again. If it stays, check `docker service logs dokploy`."
        : /sign-in|401|403|credential/i.test(err)
          ? "Dokploy accepts the password, but doesn't let the dashboard in. If this Dokploy is new, it may still be creating the account: wait two minutes, then run `switchyard up` again. Otherwise, check that this account is an admin in Dokploy."
          : `The container could not reach Dokploy at ${cfg.dokployUrlInContainer}.\nIf service DNS doesn't resolve in your setup, point it at the host instead:\n  switchyard config set dokployUrlInContainer http://host.docker.internal:${cfg.dokployPort}`;
    throw new UserError(`Dashboard is running but can't talk to Dokploy (${err}).\n${remedy}`);
  }

  // ---- local ingress (opt-in, best-effort) --------------------------------
  // Converge only when the user opted in (default false = no-op, so `up`'s
  // default behavior is unchanged). Never fatal: a broken demo proxy must not
  // fail the install.
  if (cfg.localIngress && !recovery) {
    try {
      await platform.localIngress("up", cfg, log);
      info(
        `Local ingress on http://${cfg.expose ? "<this-machine's-ip>" : "127.0.0.1"}:${cfg.localIngressHttpPort} (HTTP only — NOT real TLS).`,
      );
    } catch (e) {
      warn(`Local ingress not started (opt-in): ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ---- Claude Code (optional) ---------------------------------------------
  if (interactive && flags.claude !== false) {
    await claudeStep();
  }

  // ---- summary -------------------------------------------------------------
  // Only managed Linux servers rely on Dokploy's public proxy. Desktop
  // routes use the independent switchyard-traefik container checked above.
  const traefik = cfg.platform === "linux" && !cfg.skipTraefik
    ? await docker(["container", "inspect", "dokploy-traefik", "--format", "{{.State.Status}} {{.RestartCount}}"])
    : undefined;
  const missing = traefik && traefik.code !== 0 && !(await serviceExists("dokploy-traefik"));
  const down = traefik?.code === 0 && traefik.stdout.trim() !== "running 0" && !(await staysUp("dokploy-traefik"));
  const sitesDown = missing || down;
  const dashHost = cfg.expose ? "<this-machine's-ip>" : "127.0.0.1";
  const sudo = process.env.SUDO_USER ? "sudo " : "";
  const command = VIA_NPX ? "npx switchyard-cli@latest" : "switchyard";
  p.note(
    [
      `Dokploy     ${base}`,
      `Switchyard  http://${dashHost}:${cfg.dashboardPort}`,
      `Agent       http://${dashHost}:${cfg.dashboardPort}/agent`,
      `Admin       ${cfg.adminEmail}`,
      `Config      ${loaded.path}`,
      ``,
      `Settings     ${sudo}${command} config set dashboardPort 3101`,
      `Upgrade      ${sudo}npx switchyard-cli@latest up`,
      `Claude Code  ${command} claude`,
      `OpenAI Codex ${command} codex`,
      `Scoped MCP   Open Connect AI agent in the dashboard`,
      `Owner MCP    switchyard mcp --client codex (full access, also claude or cursor)`,
    ].join("\n"),
    sitesDown || health.needsOwner ? "Dashboard" : "Ready",
  );
  if (sitesDown) {
    throw new UserError(
      "The dashboard works, but your sites can't be reached, because Traefik isn't running.\n" +
        (missing
          ? "The messages further up say why. When that's fixed, run `switchyard up` again.\n"
          : "`docker logs dokploy-traefik` says why. When that's fixed, run `docker restart dokploy-traefik`.\n") +
        "If another program serves your sites, run `switchyard up --skip-traefik`. That removes Dokploy's Traefik.",
    );
  }
  p.outro(
    cfg.expose
      ? pc.yellow(`The dashboard is exposed on all interfaces. Sign in at /login with your Dokploy account — ${cfg.adminEmail} works. There's no TLS; put an HTTPS proxy in front for untrusted networks.`)
      : `Dashboard bound to 127.0.0.1. Sign in at /login with your Dokploy account (${cfg.adminEmail}). Remote access: ssh -L ${cfg.dashboardPort}:127.0.0.1:${cfg.dashboardPort} <user>@<server>`,
  );
}

function overlayFlags(cfg: SwitchyardConfig, flags: UpFlags): void {
  if (flags.hostIp !== undefined) setHostIp(cfg, flags.hostIp);
  if (flags.dokployPort !== undefined) cfg.dokployPort = flags.dokployPort;
  if (flags.dashboardPort !== undefined) cfg.dashboardPort = flags.dashboardPort;
  if (flags.expose) cfg.expose = true;
  if (flags.skipTraefik) cfg.skipTraefik = true;
  if (flags.httpLogs !== undefined) cfg.httpLogs = flags.httpLogs;
  if (flags.tag !== undefined) cfg.imageTag = flags.tag;
  if (flags.adminName !== undefined) cfg.adminName = flags.adminName;
  // Empty: a script's variable wasn't set.
  if (flags.email && flags.email !== cfg.adminEmail) {
    cfg.adminEmail = flags.email;
    cfg.dokployKey = "";
  }
  if (flags.password) cfg.adminPassword = flags.password;
}

/**
 * Dokploy's installer needs these ports, even when Dokploy moves to another one
 * right after or runs without Traefik. Say so before anything is installed.
 */
async function assertInstallerPortsFree(cfg: SwitchyardConfig): Promise<void> {
  const busy: number[] = [];
  for (const port of [80, 443, 3000]) if (!(await portFree(port))) busy.push(port);
  if (busy.length === 0) return;
  const flags: string[] = [];
  if (busy.includes(3000) && cfg.dokployPort === 3000) flags.push(`--dokploy-port ${(await nextFreePort(3001, cfg.dashboardPort)) ?? "<free-port>"}`);
  if ((busy.includes(80) || busy.includes(443)) && !cfg.skipTraefik) flags.push("--skip-traefik");
  const [which, stop, them] = busy.length === 1
    ? [`port ${busy[0]} is`, "the program that uses it", "that program"]
    : [`ports ${new Intl.ListFormat("en").format(busy.map(String))} are`, "the programs that use them", "those programs"];
  throw new UserError(
    `Dokploy's installer needs ports 80, 443 and 3000, but ${which} already in use. Stop ${stop}, then run this again.\n` +
      (flags.length > 0
        ? `To start ${them} again after the install, add \`${flags.join(" ")}\` to the command.` +
          (flags.includes("--skip-traefik") ? " Without Traefik, your apps' links don't work." : "")
        : `You can start ${them} again after the install.`),
  );
}

async function resolveBusyPort(
  what: string,
  port: number,
  flag: string,
  interactive: boolean,
  except: number,
): Promise<number> {
  const next = await nextFreePort(port + 1, except);
  if (interactive && next !== null) {
    const use = await askConfirm({
      message: `Port ${port} for ${what} is already in use. Use ${next} instead?`,
      initialValue: true,
    });
    if (use) return next;
    throw new UserError(`Port ${port} is busy. Re-run with ${flag} <free-port>.`);
  }
  throw new UserError(
    `Port ${port} for ${what} is already in use.` +
      (next !== null ? ` Try ${flag} ${next}.` : ` Pass ${flag} <free-port>.`),
  );
}

/**
 * Converge on working admin credentials against a live Dokploy:
 * sign-in with what we know; if that fails, try registering it (fresh
 * install); if registration is rejected the install already has an admin —
 * prompt for the existing credentials (interactive) or fail with guidance.
 * One from --password (`given`) is never replaced.
 */
export async function ensureAdmin(
  cfg: SwitchyardConfig, base: string, interactive: boolean, configFilePath: string, given: boolean,
  preserveStored = false,
): Promise<"ok" | "two-factor"> {
  let lastRejection = "";

  const attempt = async (email: string, password: string): Promise<"ok" | "two-factor" | false> => {
    const probe = await signInProbe(base, email, password, configFilePath).catch((error: unknown) => {
      if (!(error instanceof DokployAuthError) || error.reason !== "session") throw error;
      throw new UserError(`${error.message} \`up\` takes one with --email and --password.`);
    });
    if (probe === "unreachable") {
      throw new UserError(`Dokploy at ${base} stopped answering during sign-in — check \`docker service logs dokploy\`.`);
    }
    if (probe === "ok" || probe === "two-factor") {
      if (cfg.adminEmail !== email) cfg.dokployKey = "";
      cfg.adminEmail = email;
      cfg.adminPassword = password;
      if (probe === "ok") ok(`Signed into Dokploy as ${email}.`);
      else info("Dokploy requires two-step sign-in. Continue in the dashboard.");
      return probe;
    }
    // Save a first account in case the response is lost. A public settings
    // probe alone cannot authorize overwriting an existing account.
    if (!preserveStored && await hasNoAdmin(base)) {
      saveConfig({ ...cfg, adminEmail: email, adminPassword: password, dokployKey: "" }, configFilePath);
    }
    const su = await signUp(base, cfg.adminName, email, password);
    if (su.status === "created") {
      cfg.adminEmail = email;
      cfg.adminPassword = password;
      cfg.dokployKey = "";
      ok(`Admin account created: ${email}`);
      return "ok";
    }
    if (su.status === "unreachable") {
      throw new UserError(`Dokploy at ${base} stopped answering during registration: ${su.message}`);
    }
    lastRejection = su.message;
    return false;
  };

  if (cfg.adminEmail && cfg.adminPassword) {
    const first = await attempt(cfg.adminEmail, cfg.adminPassword);
    if (first) return first;
    if (!given && (await replaceWeakPassword(cfg, base, preserveStored ? undefined : configFilePath))) {
      info(`Dokploy won't take the stored admin password for a new account. The new one: ${pc.bold(cfg.adminPassword)}`);
      const next = await attempt(cfg.adminEmail, cfg.adminPassword);
      if (next) return next;
    }
    const isNew = await hasNoAdmin(base);
    if (!interactive) {
      throw new UserError(isNew
        ? `Dokploy didn't create an account for ${cfg.adminEmail} (${lastRejection}). Check the email address, and pass a password with ${PASSWORD_RULE}.`
        : `Could not sign in as ${cfg.adminEmail} and registration was rejected (${lastRejection}).\n` +
          `This Dokploy already has an admin — pass its credentials with --email/--password, or fix the config file.`);
    }
    warn(isNew
      ? `Dokploy didn't create an account for ${cfg.adminEmail}. Check the email address, and use a password with ${PASSWORD_RULE}.`
      : `Stored credentials for ${cfg.adminEmail} were rejected. This Dokploy already has an admin — enter its credentials.`);
  } else if (!interactive) {
    throw new UserError("No admin credentials available. Re-run with --email and --password.");
  } else {
    info(await hasNoAdmin(base)
      ? "This Dokploy has no account yet. Choose its admin account (Switchyard signs in with it)."
      : "This Dokploy install already exists — enter its admin credentials (Switchyard signs in with them).");
  }

  for (let i = 0; i < 3; i++) {
    const email = await askText({
      message: "Dokploy admin email",
      initialValue: cfg.adminEmail || undefined,
      validate: (v) => (isValidEmail(v) ? undefined : EMAIL_HINT),
    });
    const password = await askPassword({ message: "Dokploy admin password" });
    const next = await attempt(email, password);
    if (next) return next;
    const hint = isStrongPassword(password) ? "" : ` A new account needs ${PASSWORD_RULE}.`;
    warn(`Sign-in failed${lastRejection ? ` (registration also rejected: ${lastRejection})` : ""}.${hint} Try again.`);
  }
  throw new UserError("Could not authenticate with Dokploy after 3 attempts.");
}

async function claudeStep(): Promise<void> {
  const version = await agentVersion("claude");
  if (version) {
    info(`Claude Code detected (${version}) — run \`switchyard claude\` to launch it.`);
    return;
  }
  const install = await askConfirm({
    message: "Claude Code CLI not found. Install it now? (npm install -g @anthropic-ai/claude-code)",
    initialValue: true,
  });
  if (!install) {
    info("Skipped. Later: npm install -g @anthropic-ai/claude-code");
    return;
  }
  info("Installing Claude Code…");
  const { code } = await run("npm", ["install", "-g", "@anthropic-ai/claude-code"], { shell: process.platform === "win32" });
  if (code === 0) {
    ok("Claude Code installed. Run `switchyard claude` to launch it — its first run walks you through sign-in.");
  } else {
    warn("npm install failed — install manually: npm install -g @anthropic-ai/claude-code");
  }
}
