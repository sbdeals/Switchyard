import { assertHostConfigWritable, hostConfigPath, loadHostConfig, saveConfig } from "../core/config.js";
import { probeDocker, withDesktopDockerContext } from "../core/docker.js";
import { UserError } from "../core/errors.js";
import { ensureHttpLogs } from "../core/http-logs.js";
import { ensureSwitchyard } from "../core/switchyard-container.js";
import { p, pc } from "../core/prompts.js";
import { platformFor } from "../platform/index.js";
import { CLI_VERSION } from "../version.js";

/**
 * `switchyard local-ingress <up|down>` — opt-in, best-effort local ingress.
 * Runs a second Traefik on alternate host ports (default 8080/8443) that
 * reuses Dokploy's generated config, so domains route locally over plain HTTP.
 * NOT real TLS: real HTTPS custom domains need a Linux host on 80/443 or a
 * tunnel. The chosen state is persisted (`localIngress`), so `switchyard up`
 * re-converges it after a reboot.
 */
export async function localIngressCommand(action: string): Promise<void> {
  if (action !== "up" && action !== "down") {
    throw new UserError(`Unknown action: ${action} (expected up|down)`);
  }
  p.intro(pc.bold(`switchyard v${CLI_VERSION} — local-ingress ${action}`));

  assertHostConfigWritable(hostConfigPath());
  const loaded = loadHostConfig();
  return withDesktopDockerContext(() => changeProxy(action, loaded), true);
}

async function changeProxy(action: "up" | "down", { config: cfg, path }: ReturnType<typeof loadHostConfig>) {
  const probe = await probeDocker();
  if (probe.availability !== "ok") {
    throw new UserError(
      probe.hint ?? (cfg.platform === "docker-desktop"
        ? process.platform === "darwin"
          ? "Docker isn't reachable — start your engine (Docker Desktop, OrbStack, or `colima start`) and retry."
          : "Docker isn't reachable — start Docker Desktop and retry."
        : "Docker isn't reachable — start Docker and retry."),
    );
  }

  // Only desktop dashboards embed the local routing state, including port 80.
  // Stopping the proxy elsewhere must not trigger a dashboard upgrade.
  const removeDesktopRoute = cfg.platform === "docker-desktop" && cfg.localIngress;
  cfg.localIngress = action === "up";
  const platform = platformFor(cfg.platform);
  await platform.localIngress(action, cfg, (m) => p.log.step(m));

  // A failed first start must not advertise a missing proxy.
  saveConfig(cfg, path);
  if (action === "up") {
    await ensureHttpLogs(cfg, (m) => p.log.step(m)).catch((e) => p.log.warn(e instanceof Error ? e.message : String(e)));
    saveConfig(cfg, path);
  }
  if (action === "up" || removeDesktopRoute) {
    await ensureSwitchyard(cfg, CLI_VERSION, (m) => p.log.step(m), { refreshRunningOnly: true });
  }
  if (action === "up") {
    p.log.warn(
      "HTTP only — this is NOT real TLS. Real HTTPS custom domains need a Linux host on 80/443 or a tunnel (cloudflared).",
    );
    p.note(
      [
        `Ingress    http://${cfg.expose ? "<this-machine's-ip>" : "127.0.0.1"}:${cfg.localIngressHttpPort}`,
        ``,
        `Point a domain at 127.0.0.1 (add it to your hosts file), attach it to an`,
        `app in the dashboard with certificate "None" + HTTPS off, then open it at`,
        `http://<host>:${cfg.localIngressHttpPort}.`,
      ].join("\n"),
      "Local ingress up",
    );
    p.outro("Local ingress running. Stop it with `switchyard local-ingress down`.");
  } else {
    p.outro("Local ingress stopped.");
  }
}
