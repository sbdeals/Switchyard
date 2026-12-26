import { lookup } from "node:dns";
import { request as http, type IncomingMessage } from "node:http";
import { request as https } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { HttpError, parseJSON, readBytes } from "./http.js";

const privateIPs = new BlockList();
privateIPs.addSubnet("127.0.0.0", 8);
privateIPs.addSubnet("10.0.0.0", 8);
privateIPs.addSubnet("172.16.0.0", 12);
privateIPs.addSubnet("192.168.0.0", 16);
privateIPs.addSubnet("100.64.0.0", 10);

const blockedIPs = new BlockList();
blockedIPs.addSubnet("169.254.0.0", 16);
blockedIPs.addSubnet("0.0.0.0", 8);
blockedIPs.addSubnet("224.0.0.0", 3);
blockedIPs.addAddress("100.100.100.200"); // Alibaba instance metadata inside the CGNAT range
blockedIPs.addAddress("168.63.129.16"); // Azure platform services
blockedIPs.addSubnet("fe80::", 10, "ipv6");
blockedIPs.addSubnet("ff00::", 8, "ipv6");
blockedIPs.addAddress("::", "ipv6");
blockedIPs.addAddress("fd00:ec2::254", "ipv6");
blockedIPs.addSubnet("64:ff9b::", 96, "ipv6"); // NAT64 can embed a blocked IPv4 address
blockedIPs.addSubnet("64:ff9b:1::", 48, "ipv6");

class DestinationError extends Error {
  // MQTT.js forwards socket errors to the audit handler only if they carry a code.
  readonly code = "ERR_INVALID_DESTINATION";
}

function checkAddress(ip: string, localOnly: boolean) {
  const version = isIP(ip);
  if (!version || ip.includes("%")) throw new DestinationError("Invalid destination address");
  // BlockList also matches IPv4 rules against IPv4-mapped IPv6 addresses.
  if (blockedIPs.check(ip, version === 6 ? "ipv6" : "ipv4")) {
    throw new DestinationError("Blocked reserved, link-local or metadata address");
  }
  if (localOnly && !(version === 6 ? ip === "::1" : privateIPs.check(ip))) {
    throw new DestinationError("Privacy guard: LOCAL_AI_ONLY requires a private or loopback address");
  }
}

export function destination(value: string, localOnly: boolean) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new DestinationError("Invalid destination URL");
  }
  // Reject ambiguous authorities before URL normalization can erase empty
  // credentials, reinterpret backslashes or silently discard control bytes.
  if (!/^https?:\/\/[^/?#@]+(?:[/?]|$)/i.test(value) || /[\x00-\x20\x7f\\#]/.test(value) ||
      url.username || url.password || url.port === "0") {
    throw new DestinationError("Use HTTP(S) without URL credentials or fragments");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) checkAddress(host, localOnly);
  else if (localOnly && host !== "host.docker.internal" && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host)) {
    throw new DestinationError("Privacy guard: LOCAL_AI_ONLY blocks public model URLs");
  }
  return url;
}

export function headerToken(token: string) {
  if (!/^[\x21-\x7e]{1,4096}$/.test(token)) throw new Error("Invalid service token");
  return token;
}

// The body parser bounds nesting. Check decoded values too, so a service
// cannot reflect an escaped header credential into an audit or dashboard.
export function parseReply(body: Buffer, token?: string): unknown {
  function reflected(value: unknown): boolean {
    if (typeof value === "string") return value.includes(token!);
    return !!value && typeof value === "object" && Object.values(value).some(reflected);
  }
  try {
    const value = parseJSON(body);
    if (!token || !reflected(value)) return value;
  } catch { /* Do not expose response fragments from a JSON syntax error. */ }
  throw new Error("Invalid service response");
}

async function readReply(res: IncomingMessage) {
  const status = res.statusCode ?? 0;
  try {
    if (status < 200 || status >= 300) throw new DestinationError(`Remote endpoint returned HTTP ${status}`);
    return await readBytes(res, 1024 * 1024);
  } catch (error) {
    res.destroy();
    if (error instanceof HttpError && error.status === 413) throw new DestinationError("Response exceeds 1 MiB");
    throw error;
  }
}

// Revalidate all answers on each connection, including MQTT reconnects.
// A separate DNS preflight would let the socket receive a different address.
export function checkedLookup(localOnly: boolean): LookupFunction {
  return (host, options, callback) => {
    lookup(host, { ...options, all: true }, (error, addresses) => {
      if (error || !addresses?.length) return callback(new DestinationError("DNS resolution failed"), []);
      try {
        for (const { address } of addresses) checkAddress(address, localOnly);
      } catch (e) {
        return callback(e as Error, []);
      }
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

// Direct sockets only. Validate literals at the point of use and pass all
// validated DNS results straight to the socket. Never follow redirects.
export async function requestJSON(url: URL, body: string | undefined, headers: Record<string, string>, localOnly: boolean, timeout: number) {
  const target = destination(url.href, localOnly);
  const request = target.protocol === "https:" ? https : http;
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      const req = request(target, {
        method: body === undefined ? "GET" : "POST",
        headers: body === undefined ? headers : {
          ...headers, "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body))
        },
        signal: AbortSignal.timeout(timeout),
        agent: false,
        lookup: checkedLookup(localOnly),
      }, res => resolve(readReply(res)));
      req.on("error", reject);
      req.on("upgrade", (_, socket) => {
        socket.destroy();
        reject(new DestinationError("Unexpected HTTP upgrade"));
      });
      req.end(body);
    });
  } catch (error) {
    if (error instanceof DestinationError) throw error;
    throw new Error("Remote endpoint unavailable");
  }
}

export function postJSON(url: URL, body: string, headers: Record<string, string>, localOnly: boolean, timeout: number) {
  return requestJSON(url, body, headers, localOnly, timeout);
}
