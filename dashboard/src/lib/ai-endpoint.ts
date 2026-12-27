import { isIP } from "node:net";
import { classifyDomainAddress } from "./domain-status-address.ts";

/** Apply to URL literals and to every address returned by the socket lookup. */
export function isAiAddressAllowed(address: string): boolean {
  if (address.includes("%")) return false;
  if (isIP(address) === 4) {
    // Localhost, private LANs and Tailscale are intended destinations. Never
    // permit link-local (including cloud metadata) or Alibaba's metadata IP.
    const [a = 0, b] = address.split(".").map(Number);
    return a !== 0 && a < 224 && !(a === 169 && b === 254) && address !== "100.100.100.200";
  }
  if (isIP(address) !== 6) return false;
  const host = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  if (host === "::1") return true;
  if (/^f[cd][0-9a-f]{2}:/.test(host)) return host !== "fd00:ec2::254" && host !== "fd20:ce::254";
  // Disallow mapped IPv4 and transition addresses that can hide blocked IPs.
  return !host.startsWith("::") && classifyDomainAddress(host) === "public";
}

/** Only bare HTTP(S) bases, including a proxy path safe to place in dotenv. */
export function normalizeAiEndpoint(value: unknown): string {
  const invalid = new Error("Enter an HTTP(S) endpoint without credentials, query parameters or fragments.");
  if (typeof value !== "string" || value.length > 2048) throw invalid;
  // URL() alone accepts missing slashes, empty credentials and nonstandard
  // numeric hosts, and silently removes newlines and tabs.
  const match = /^https?:\/\/(\[[\da-f:.]+\]|[a-z0-9.-]+)(?::\d{1,5})?(?:\/[\w.~/-]*)?$/i.exec(value);
  if (!match || !URL.canParse(value) || /\/\.{1,2}(?:\/|$)/.test(value)) throw invalid;
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.port === "0" || (isIP(host) === 4 && match[1] !== host)) throw invalid;
  if (isIP(host)) {
    if (!isAiAddressAllowed(host)) throw invalid;
  } else {
    const name = host.replace(/\.$/, "");
    if (name.length > 253 || !name.split(".").every((label) =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      name === "metadata" || name === "metadata.google.internal" || name.endsWith(".metadata.google.internal")) {
      throw invalid;
    }
  }
  return url.href.replace(/\/+$/, "");
}

export function openAiBaseUrl(endpointUrl: string): string {
  const endpoint = normalizeAiEndpoint(endpointUrl);
  return endpoint.endsWith("/v1") ? endpoint : `${endpoint}/v1`;
}
