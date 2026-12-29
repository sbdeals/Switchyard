import { readFileSync } from "node:fs";

import {
  CONFIG_KEY_TYPES,
  SECRET_KEYS,
  coerceConfigValue,
  dokployBaseUrl,
  isUserConfig,
  loadConfig,
  saveConfig,
  type ConfigKey,
} from "../core/config.js";
import { dockerOk, probeDocker } from "../core/docker.js";
import { clearSession, withSessionLock } from "../core/dokploy-session.js";
import { UserError } from "../core/errors.js";
import { setHostIp } from "../core/host-ip.js";
import { askPassword, p, pc } from "../core/prompts.js";
import {
  CONTAINER_NAME,
  ensureSwitchyard,
  waitSwitchyardHealthy,
} from "../core/switchyard-container.js";
import { CLI_VERSION } from "../version.js";

export interface ConfigFlags {
  restart?: boolean; // commander --no-restart -> restart:false
  showSecrets?: boolean;
}

function assertKey(key: string): ConfigKey {
  if (!Object.hasOwn(CONFIG_KEY_TYPES, key)) {
    throw new UserError(
      `Unknown config key. Choose one of ${Object.keys(CONFIG_KEY_TYPES).join(", ")}`,
    );
  }
  return key as ConfigKey;
}

export async function configCommand(
  action: string,
  key: string | undefined,
  value: string | undefined,
  flags: ConfigFlags,
): Promise<void> {
  const { config: cfg, path } = loadConfig();

  switch (action) {
    case "list": {
      console.log(pc.dim(`# ${path}`));
      for (const k of Object.keys(CONFIG_KEY_TYPES) as ConfigKey[]) {
        const raw = cfg[k];
        const shown =
          SECRET_KEYS.has(k) && !flags.showSecrets && raw !== ""
            ? "********  (use --show-secrets)"
            : String(raw);
        console.log(`${k} = ${shown}`);
      }
      return;
    }
    case "get": {
      if (!key) throw new UserError("Usage: switchyard config get <key>");
      const k = assertKey(key);
      console.log(String(cfg[k]));
      return;
    }
    case "set": {
      if (!key) throw new UserError("Usage: switchyard config set <key> <value>");
      const k = assertKey(key);
      if (value === undefined) {
        if (!SECRET_KEYS.has(k)) throw new UserError("Usage: switchyard config set <key> <value>");
        value = process.stdin.isTTY
          ? await askPassword({ message: `Enter ${k}` })
          : readFileSync(0, "utf8").replace(/\r?\n$/, "");
        if (!value) throw new UserError(`No value supplied for ${k}. To clear it, pass an explicit empty string.`);
      }
      const coerced = coerceConfigValue(k, value);
      const updated = await withSessionLock(path, async () => {
        const current = loadConfig(path).config;
        const base = dokployBaseUrl(current);
        if (k === "adminPassword" && (base !== dokployBaseUrl(cfg) || current.adminEmail !== cfg.adminEmail)) {
          throw new UserError("The configured Dokploy endpoint or email changed while setting the password. Check the account and enter the password again.");
        }
        if (k === "dokployKey" && (base !== dokployBaseUrl(cfg) || current.adminEmail !== cfg.adminEmail || current.dokployUrlInContainer !== cfg.dokployUrlInContainer)) {
          throw new UserError("The configured Dokploy endpoint or email changed while setting the key. Check the account and enter the key again.");
        }
        const next = { ...current, [k]: coerced };
        if (k === "hostIp") setHostIp(next, String(coerced));
        const endpointChanged = base !== dokployBaseUrl(next);
        if (endpointChanged && current.adminPassword && (k === "dokployUrl" || isUserConfig(path))) {
          throw new UserError("This config contains a password for the current Dokploy endpoint. Use a separate SWITCHYARD_CONFIG for the new endpoint, or clear adminPassword before switching.");
        }
        if (current.dokployKey && ((endpointChanged && k === "dokployUrl") || current.dokployUrlInContainer !== next.dokployUrlInContainer)) {
          throw new UserError("Clear dokployKey before changing the Dokploy endpoint.");
        }
        if (k === "adminEmail" && current.adminEmail !== next.adminEmail) next.dokployKey = "";
        if (endpointChanged || (["adminEmail", "adminPassword"].includes(k) && (current[k] !== coerced || coerced === ""))) {
          clearSession(path);
        }
        saveConfig(next, path);
        return next;
      });
      p.log.success(`${k} = ${SECRET_KEYS.has(k) && !flags.showSecrets ? "********" : String(coerced)} (saved to ${path})`);
      if (isUserConfig(path) || updated.dokployUrl || k === "dokployUrl") {
        p.log.info("Client config saved. To change the local installation, edit its host config.");
        return;
      }

      if (k === "expose" && coerced === true) {
        p.log.warn(
          "expose=true publishes the dashboard on ALL interfaces. It requires a Dokploy login, but has no TLS — front it with an HTTPS proxy off trusted networks. Applied on the next container recreate.",
        );
      }
      if (k === "sessionSecret") {
        p.log.warn("Rotating sessionSecret signs out every logged-in user on the next container recreate.");
      }
      if (k === "assumeHttps" && coerced === true) {
        p.log.warn(
          "assumeHttps=true marks the session cookie Secure unconditionally. Only use it behind an HTTPS proxy that terminates TLS: over plain HTTP the browser drops the cookie and nobody can sign in.",
        );
      }
      if (k === "dokployPort") {
        // The dashboard gets the new port from the same command, together with Dokploy.
        p.log.info("To move Dokploy to this port, run " + (updated.platform === "linux"
          ? `\`switchyard up --dokploy-port ${updated.dokployPort}\`. Without the option, \`up\` keeps the old port.`
          : "`switchyard down`, then `switchyard up`. Without `down`, `up` keeps the old port."));
        return;
      }
      if (k === "httpLogs") {
        p.log.info(coerced
          ? "Run `switchyard up` to configure Traefik logging, retention, and its read-only dashboard mount."
          : "Run `switchyard up` too. If Traefik records visits to your sites, it goes on until then.");
      }
      if (k === "localIngress" && coerced === true) {
        p.log.info("Start the demo proxy with `switchyard local-ingress up` (or it converges on the next `switchyard up`).");
      }

      if (flags.restart === false) {
        p.log.info("Skipped container restart (--no-restart). Apply later with `switchyard up`.");
        return;
      }
      if ((await probeDocker()).availability !== "ok" || !(await dockerOk(["container", "inspect", CONTAINER_NAME]))) {
        p.log.info("No running Switchyard container to update — the setting applies on the next `switchyard up`.");
        return;
      }
      const result = await ensureSwitchyard(updated, CLI_VERSION, (m) => p.log.step(m));
      if (result === "unchanged") {
        p.log.info("Container spec unchanged — nothing to restart.");
        return;
      }
      const health = await waitSwitchyardHealthy(updated.dashboardPort);
      if (health.deep) p.log.success("Container recreated and healthy.");
      else if (health.shallow) p.log.warn(`Container recreated but the Dokploy probe failed: ${health.deepError ?? "unknown"}`);
      else p.log.warn(`Container recreated but not answering yet — check \`docker logs ${CONTAINER_NAME}\`.`);
      return;
    }
    default:
      throw new UserError("Unknown config action. Use list, get or set.");
  }
}
