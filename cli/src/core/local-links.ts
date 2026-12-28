import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { isLocalDokployEndpoint, type SwitchyardConfig } from "./config.js";
import type { DeployDomain } from "./deploy-output.js";

export function deployRouting(cfg: SwitchyardConfig) {
  // Docker Desktop never provisions system Traefik, even with skipTraefik=false.
  if (!isLocalDokployEndpoint(cfg) || (cfg.platform === "linux" && (!cfg.skipTraefik || !cfg.localIngress))) {
    return { autoDomain: !isLocalDokployEndpoint(cfg) || !cfg.skipTraefik };
  }
  return {
    autoDomain: false,
    localOnly: true,
    localPort: cfg.localIngress === true ? cfg.localIngressHttpPort : undefined,
    exposed: cfg.expose,
  };
}

/** Only probe simple local root routes. Never send credentials, resolve
 * a supplied hostname, visit a supplied path or follow redirects. */
export function localRoot(domain: DeployDomain) {
  return domain.enabled !== false && !domain.https && (!domain.path || domain.path === "/") &&
    typeof domain.host === "string" && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.localhost$/i.test(domain.host);
}

function status(host: string, port: number): Promise<number> {
  return new Promise(resolve => {
    const req = request({
      hostname: "127.0.0.1", port, method: "GET", path: "/", agent: false,
      headers: { Host: port === 80 ? host : host + ":" + port },
      signal: AbortSignal.timeout(1500),
    }, response => {
      response.destroy();
      resolve(response.statusCode ?? 0);
    });
    req.on("error", () => resolve(0));
    req.end();
  });
}

// A model server or a different application might own this port. Traefik
// must reject an unknown host before a 2xx for the named host means anything.
export async function localRouterResponds(port: number) {
  return Number.isInteger(port) && port > 0 && port <= 65535 &&
    await status(randomUUID() + ".localhost", port) === 404;
}

export async function readyLocalUrl(domain: DeployDomain, port: number, timeoutMs = 30_000) {
  if (!localRoot(domain) || !Number.isInteger(port) || port < 1 || port > 65535) return;
  const deadline = Date.now() + timeoutMs;
  do {
    if (!(await localRouterResponds(port))) return;
    const code = await status(domain.host, port);
    if (code >= 200 && code < 300) return "http://" + domain.host + (port === 80 ? "" : ":" + port);
    if (Date.now() >= deadline) return;
    await delay(750);
  } while (Date.now() < deadline);
}
