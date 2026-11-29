import { Resolver } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { classifyDomainAddress } from "./domain-status-address";

/** Only static reasons escape into the Build tab; never remote bodies, URLs or credentials. */
export class DockerfileDetectionError extends Error {}

export type GitHttpRequest = (url: URL, options: {
  signal: AbortSignal;
  maxBytes: number;
  body?: Buffer;
  headers?: Record<string, string>;
}) => Promise<{ status: number; body: Buffer; url: URL }>;

function normalizedHost(value: string): string {
  const bare = value.toLowerCase().replace(/^\[|\]$/g, "");
  const host = bare.includes(":") ? bare : bare.replace(/\.$/, "");
  // URL canonicalizes equivalent IPv6 spellings without resolving any DNS.
  return isIP(host) === 6 ? new URL(`http://[${host}]/`).hostname.slice(1, -1) : host;
}

/** Operator-owned server env only: exact hosts/IPs, never URL, wildcard or CIDR rules. */
function allowedGitHosts(): Set<string> {
  const allowed = new Set<string>();
  for (const value of (process.env.SWITCHYARD_GIT_DETECT_ALLOW_HOSTS ?? "").split(",")) {
    const entry = value.trim();
    if (!entry) continue;
    // Brackets are only valid around a complete IPv6 literal, with no port.
    if ((entry.includes("[") || entry.includes("]")) &&
      (!/^\[[^\]]+\]$/.test(entry) || isIP(entry.slice(1, -1)) !== 6)) continue;
    const host = normalizedHost(entry);
    if (isIP(host)) {
      allowed.add(host);
      continue;
    }
    if (host.length > 253 || !host.split(".").every((label) =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) continue;
    // Reject alternate numeric IPv4 spellings instead of broadening an exception.
    try {
      if (new URL(`http://${host}/`).hostname === host) allowed.add(host);
    } catch { /* Invalid entries grant no exception. */ }
  }
  return allowed;
}

export function validatePublicGitUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new DockerfileDetectionError("invalid repository URL"); }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new DockerfileDetectionError("a public HTTP(S) repository URL without credentials is required");
  }
  const host = normalizedHost(url.hostname);
  if (!host || (!allowedGitHosts().has(host) &&
    (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") ||
      (isIP(host) && classifyDomainAddress(host) !== "public")))) {
    throw new DockerfileDetectionError("repository address is not public");
  }
  return url;
}

async function resolvePublicAddress(host: string, signal: AbortSignal): Promise<string> {
  if (signal.aborted) throw new DockerfileDetectionError("timed out after 8 seconds");
  host = normalizedHost(host);
  const allowed = allowedGitHosts();
  if (isIP(host)) {
    if (classifyDomainAddress(host) !== "public" && !allowed.has(host)) {
      throw new DockerfileDetectionError("repository address is not public");
    }
    return host;
  }
  const resolver = new Resolver({ timeout: 2000, tries: 1 });
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const answers = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
    const addresses = answers.flatMap((answer) => answer.status === "fulfilled" ? answer.value : []);
    if (!addresses.length) throw new DockerfileDetectionError("repository DNS lookup failed");
    // A hostname exception trusts that operator-controlled name's DNS. An IP
    // exception trusts only that address; mixed unlisted private answers fail closed.
    if (addresses.some((address) => classifyDomainAddress(address) === "invalid" ||
      (!allowed.has(host) && classifyDomainAddress(address) !== "public" && !allowed.has(normalizedHost(address))))) {
      throw new DockerfileDetectionError("repository address is not public");
    }
    return addresses[0];
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/** No cookies/auth, no automatic redirects, verified TLS and a DNS-pinned socket. */
export const publicGitRequest: GitHttpRequest = async (initialUrl, options) => {
  let url = initialUrl;
  for (let redirects = 0; redirects <= 3; redirects++) {
    // Queries are only generated locally (Git API refs and smart-HTTP discovery).
    const clean = new URL(url);
    clean.search = "";
    validatePublicGitUrl(clean.href);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const address = await resolvePublicAddress(host, options.signal);
    if (options.signal.aborted) throw new DockerfileDetectionError("timed out after 8 seconds");
    const response = await new Promise<{ status: number; body: Buffer; location?: string }>((resolve, reject) => {
      const request = (url.protocol === "https:" ? httpsRequest : httpRequest)({
        hostname: host,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: url.pathname + url.search,
        method: options.body ? "POST" : "GET",
        headers: { "User-Agent": "Switchyard-Dockerfile-Detection", "Accept-Encoding": "identity", ...options.headers },
        // Keep the original hostname for Host, SNI and certificate validation,
        // while lookup cannot resolve it again to an unchecked address.
        lookup: (_hostname, _lookupOptions, callback) => callback(null, address, isIP(address)),
        family: isIP(address),
        rejectUnauthorized: true,
        agent: false,
        signal: options.signal,
      }, (incoming) => {
        const status = incoming.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status)) {
          incoming.destroy();
          resolve({ status, body: Buffer.alloc(0), location: incoming.headers.location });
          return;
        }
        const encoding = incoming.headers["content-encoding"];
        if ((encoding && encoding !== "identity") || Number(incoming.headers["content-length"]) > options.maxBytes) {
          incoming.destroy();
          reject(new DockerfileDetectionError("repository response exceeded the size limit"));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        incoming.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > options.maxBytes) {
            incoming.destroy();
            reject(new DockerfileDetectionError("repository response exceeded the size limit"));
          } else chunks.push(chunk);
        });
        incoming.on("end", () => resolve({ status, body: Buffer.concat(chunks) }));
        incoming.on("error", reject);
        incoming.on("aborted", () => reject(new DockerfileDetectionError("repository response was interrupted")));
      });
      request.on("error", reject);
      request.end(options.body);
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) return { ...response, url };
    if (!response.location || redirects === 3 || (options.body && ![307, 308].includes(response.status))) {
      throw new DockerfileDetectionError("repository redirect could not be followed safely");
    }
    const next = new URL(response.location, url);
    if (url.protocol === "https:" && next.protocol !== "https:") {
      throw new DockerfileDetectionError("repository redirect could not be followed safely");
    }
    url = next;
  }
  throw new DockerfileDetectionError("too many repository redirects");
};
