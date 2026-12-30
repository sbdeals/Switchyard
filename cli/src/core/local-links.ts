import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { isLocalDokployEndpoint, type SwitchyardConfig } from "./config.js";
import type { DeployDomain } from "./deploy-output.js";
import { sleep } from "./util.js";

export interface DeployRouting {
  autoDomain?: boolean;
  localOnly?: boolean;
  localPort?: number;
  exposed?: boolean;
}

export function deployRouting(cfg: SwitchyardConfig): DeployRouting {
  if (!isLocalDokployEndpoint(cfg)) return { autoDomain: true };
  // The optional Linux demo proxy does not change system Traefik's routing policy.
  if (cfg.platform === "linux") return { autoDomain: !cfg.skipTraefik };
  // Desktop never installs system Traefik, even with a stale skipTraefik flag.
  return {
    autoDomain: false,
    localOnly: true,
    localPort: cfg.localIngress === true ? cfg.localIngressHttpPort : undefined,
    exposed: cfg.expose,
  };
}

/** Only probe enabled root routes on a single .localhost label. */
export function localRoot(domain: DeployDomain): boolean {
  return domain.enabled !== false && !domain.https && (domain.path == null || domain.path === "" || domain.path === "/") &&
    typeof domain.host === "string" && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.localhost$/i.test(domain.host);
}

function authority(host: string, port: number) {
  return port === 80 ? host : `${host}:${port}`;
}

// Connect to loopback directly. Send only the browser's Host header, never
// credentials or a supplied path. node:http does not follow redirects.
function status(host: string, port: number): Promise<number> {
  return new Promise((resolve) => {
    const req = request({
      hostname: "127.0.0.1", port, path: "/", method: "GET", agent: false,
      headers: { Host: authority(host, port) },
      signal: AbortSignal.timeout(1500),
    }, (res) => {
      res.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", () => resolve(0));
    req.end();
  });
}

// Another app may own this port. Traefik rejects unknown hosts.
export async function localRouterResponds(port: number): Promise<boolean> {
  return Number.isInteger(port) && port > 0 && port <= 65535 &&
    await status(`${randomUUID()}.localhost`, port) === 404;
}

export async function readyLocalUrl(domain: DeployDomain, port: number, timeoutMs = 30_000): Promise<string | undefined> {
  if (!localRoot(domain)) return;
  const deadline = Date.now() + timeoutMs;
  do {
    if (!await localRouterResponds(port)) return;
    const code = await status(domain.host, port);
    if (code >= 200 && code < 300) return `http://${authority(domain.host, port)}`;
    // Give Traefik and the app time to load a new route. A redirect may
    // send the browser to the host's unopened HTTPS port.
    if ((code >= 300 && code < 400) || Date.now() >= deadline) return;
    await sleep(750);
  } while (Date.now() < deadline);
}
