import { lookup } from "node:dns";
import { request as http } from "node:http";
import { request as https } from "node:https";
import { BlockList, isIP } from "node:net";

const privateIPs = new BlockList();
privateIPs.addAddress("::1", "ipv6");
privateIPs.addSubnet("127.0.0.0", 8);
privateIPs.addSubnet("10.0.0.0", 8);
privateIPs.addSubnet("172.16.0.0", 12);
privateIPs.addSubnet("192.168.0.0", 16);
privateIPs.addSubnet("100.64.0.0", 10);

const blockedIPs = new BlockList();
blockedIPs.addSubnet("169.254.0.0", 16);
blockedIPs.addSubnet("0.0.0.0", 8);
blockedIPs.addSubnet("fe80::", 10, "ipv6");
blockedIPs.addAddress("::", "ipv6");
blockedIPs.addAddress("fd00:ec2::254", "ipv6"); // IPv6 instance metadata

function checkAddress(ip: string, localOnly: boolean) {
  const family = isIP(ip) === 6 ? "ipv6" : "ipv4";
  if (blockedIPs.check(ip, family)) throw new Error("Blocked link-local or metadata address");
  if (localOnly && !privateIPs.check(ip, family)) {
    throw new Error("Privacy guard: LOCAL_AI_ONLY requires a private or loopback address");
  }
}

export function destination(value: string, localOnly: boolean) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Invalid destination URL");
  }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error("Use HTTP(S) without URL credentials or fragments");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) checkAddress(host, localOnly);
  else if (localOnly && host !== "host.docker.internal" && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host)) {
    throw new Error("Privacy guard: LOCAL_AI_ONLY blocks public model URLs");
  }
  return url;
}

// Check the actual socket destination, including Docker names. The validated
// lookup result goes straight to the socket. No second lookup or redirects.
export function postJSON(url: URL, body: string, headers: Record<string, string>, localOnly: boolean, timeout: number) {
  const request = url.protocol === "https:" ? https : http;
  return new Promise<string>((resolve, reject) => {
    const req = request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)), ...headers },
      signal: AbortSignal.timeout(timeout),
      agent: false,
      lookup(host, options, callback) {
        lookup(host, { ...options, all: true }, (error, addresses) => {
          if (error) return callback(error, []);
          try {
            for (const { address } of addresses) checkAddress(address, localOnly);
          } catch (e) {
            return callback(e as Error, []);
          }
          if (options.all) callback(null, addresses);
          else callback(null, addresses[0].address, addresses[0].family);
        });
      },
    }, res => {
      res.on("error", reject);
      const status = res.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        res.destroy();
        reject(new Error(`Remote endpoint returned HTTP ${status}`));
        return;
      }
      const parts: Buffer[] = [];
      let bytes = 0;
      res.on("data", (part: Buffer) => {
        bytes += part.length;
        if (bytes > 1024 * 1024) res.destroy(new Error("Response exceeds 1 MiB"));
        else parts.push(part);
      });
      res.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    });
    req.on("error", reject);
    req.end(body);
  });
}
