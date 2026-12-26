import "server-only";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { isValidDomainHost } from "../domain-status";
import { classifyDomainAddress } from "../domain-status-address";
import { domainStatusNetwork } from "../domain-status-network";

const blocked = () => new Error("Use a public HTTP or HTTPS address without credentials or fragments.");
const failed = () => new Error("Could not complete the public request.");

function isPublic(address: string): boolean {
  // No exception for SWITCHYARD_HOST_IP. Also exclude the Azure platform
  // virtual IP and all IPv4-mapped IPv6 forms, including mapped platform IPs.
  return classifyDomainAddress(address) === "public" && address !== "168.63.129.16"
    && (isIP(address) === 4 || /^[23][0-9a-f]{3}:/i.test(address));
}

function checkedHost(hostname: string): string {
  const host = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (isIP(host)) {
    if (!isPublic(host)) throw blocked();
  } else if (!isValidDomainHost(host) || !host.includes(".") || host.endsWith(".") ||
    /\.(?:localhost|local|internal|home|lan|home\.arpa)$/i.test(host)) {
    throw blocked();
  }
  return host;
}

/** Side-effect free for editors and dry runs. Recheck DNS just before connecting. */
export function assertPublicUrl(input: string): URL {
  if (typeof input !== "string" || input.length > 2048 || /[\s\p{Cc}\\#]/u.test(input) ||
    !/^https?:\/\/[^/?@]+(?:[/?]|$)/i.test(input) || !URL.canParse(input)) throw blocked();
  // WHATWG parsing normalizes alternate IPv4 spellings, escapes and IDNs.
  const url = new URL(input);
  if (url.href.length > 2048 || url.username || url.password || url.port === "0" || url.pathname.startsWith("//")) throw blocked();
  checkedHost(url.hostname);
  return url;
}

/** Resolve both families and reject the whole set on a single non-public answer. */
export async function publicAddresses(hostname: string): Promise<string[]> {
  const host = checkedHost(hostname);
  const addresses = await domainStatusNetwork.resolve(host, 3000).catch(() => { throw failed(); });
  if (!addresses.length || !addresses.every(isPublic)) throw blocked();
  return addresses;
}

type RequestOptions = { method?: "GET" | "HEAD" | "POST"; body?: string; headers?: Record<string, string> };
type RequestResult = { status: number; latencyMs: number; hasHsts: boolean; redirectOrigin?: string };

function redirectOrigin(status: number, location: string | undefined, base: URL): string | undefined {
  if (!location || location.length > 2048 || (status !== 301 && status !== 308)) return;
  try {
    // Used only for the publisher's apex/www checklist. Never retain the
    // Location path, query or an invalid value, any of which can hold secrets.
    return assertPublicUrl(new URL(location, base).href).origin;
  } catch {
    return undefined;
  }
}

/** Pin the socket to the checked IP. Keep the original Host and TLS identity,
 * never use a pooled connection, follow redirects or pass response bodies on. */
export async function publicRequest(input: string, options: RequestOptions = {}): Promise<RequestResult> {
  const start = performance.now();
  const url = assertPublicUrl(input);
  const host = checkedHost(url.hostname);
  const { method = "GET", body } = options;
  if (!["GET", "HEAD", "POST"].includes(method) || (body !== undefined &&
    (method !== "POST" || typeof body !== "string" || Buffer.byteLength(body) > 65536))) throw failed();
  // A configured webhook may need its own authentication. It cannot override
  // the vetted destination, HTTP framing or the caller's identity.
  const headers = options.headers ?? {};
  if (Object.keys(headers).length > 32 || Object.entries(headers).some(([name, value]) =>
    !/^[a-z0-9_-]{1,128}$/i.test(name) ||
    /^(?:host|content-length|transfer-encoding|connection|upgrade|expect|trailer|te|cookie|forwarded|origin|referer)$/i.test(name) ||
    /^(?:x-forwarded-|proxy-|sec-)/i.test(name) ||
    typeof value !== "string" || value.length > 8192 || /[\r\n\0]/.test(value))) throw failed();

  const [address] = await publicAddresses(host);
  const https = url.protocol === "https:";
  return new Promise<RequestResult>((resolve, reject) => {
    const req = (https ? httpsRequest : httpRequest)({
      hostname: address,
      port: url.port || (https ? 443 : 80),
      servername: isIP(host) ? undefined : host,
      rejectUnauthorized: true,
      agent: false,
      method,
      path: url.pathname + url.search,
      headers: {
        ...headers,
        Host: url.host,
        ...(body === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }),
      },
    }, (res) => {
      clearTimeout(timer);
      const hsts = res.headers["strict-transport-security"] || "";
      const ages = hsts.split(";").filter((value) => /^\s*max-age\b/i.test(value));
      resolve({
        status: res.statusCode ?? 0,
        redirectOrigin: redirectOrigin(res.statusCode ?? 0, res.headers.location, url),
        latencyMs: Math.round(performance.now() - start),
        hasHsts: https && ages.length === 1 && /^\s*max-age\s*=\s*0*[1-9]\d*\s*$/i.test(ages[0]),
      });
      res.destroy();
      req.destroy();
    });
    const timer = setTimeout(() => {
      req.destroy();
      reject(failed());
    }, 5000);
    req.on("error", () => {
      clearTimeout(timer);
      reject(failed());
    });
    req.end(body);
  }).catch(() => { throw failed(); });
}
