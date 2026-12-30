/** Addresses the owner types in for a brain of their own. What they lead to is checked twice: here, and again when a name is looked up. */
import { isIP } from "node:net";
import { classifyDomainAddress } from "../domain-status-address";

const PLEASE = "Enter an address like http://192.168.1.20:11434 or https://ai.example.com/v1.";
const DOCKER = "host.docker.internal";
const LIMA = "host.lima.internal";
export const hostAlias = (host: string): boolean => host === DOCKER || host === LIMA;

/** The CLI sets the Lima alias for Colima. Never take an arbitrary host from the environment. */
export const usingColima = (): boolean => process.env.SWITCHYARD_MODEL_HOST === LIMA;
export const modelComputer = (): string => usingColima() ? LIMA : DOCKER;

/** A container's loopback would reach the dashboard. Use the desktop host there. */
function localHost(host: string, typed: string, allowLocal: boolean): string {
  const computer = modelComputer();
  const unavailable = "From in here, this name means Switchyard itself. Enter this computer's address in your home network, like http://192.168.1.20:11434.";
  if (!allowLocal) throw new Error(unavailable);
  if (host === LIMA && computer !== LIMA) throw new Error(PLEASE);
  if (hostAlias(host)) return computer;
  if (!["localhost", "127.0.0.1", "[::1]"].includes(typed.toLowerCase())) throw new Error(PLEASE);
  if (computer === LIMA || Number(process.env.SWITCHYARD_COMPUTER_MEMORY) > 0) return computer;
  if (process.env.SWITCHYARD_HOST_IP || (process.platform === "linux" && process.env.NODE_ENV === "production")) throw new Error(unavailable);
  return host === "::1" ? "[::1]" : "127.0.0.1";
}

/** At home, in a private network or on the internet, but never the places where a rented server keeps its own secrets. */
export function isAllowedAddress(address: string, lookedUp?: string): boolean {
  if (address.includes("%")) return false;
  // A name may never turn into loopback. A desktop alias must stay on the local network.
  if (lookedUp && hostAlias(lookedUp) && classifyDomainAddress(address) !== "internal") return false;
  const family = isIP(address);
  if (family === 4) {
    const [a = 0, b] = address.split(".").map(Number);
    if (a === 127) return !lookedUp && address === "127.0.0.1";
    return a !== 0 && a < 224 && !(a === 169 && b === 254) && address !== "100.100.100.200";
  }
  if (family !== 6) return false;
  const host = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  if (host === "::1") return !lookedUp;
  if (/^f[cd][0-9a-f]{2}:/.test(host)) return host !== "fd00:ec2::254" && host !== "fd20:ce::254";
  // Some addresses carry another one inside of them, which could be a closed one.
  return !host.startsWith("::") && classifyDomainAddress(host) === "public";
}

/** What is meant by what was typed, as the address that questions are sent to. Throws a sentence for the owner. */
export function ownAddress(typed: string, allowLocal = false): string {
  const text = typed.trim();
  const full = /^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[\w.-]+:\d/.test(text) ? text : `http://${text}`;
  const match = /^https?:\/\/(\[[\da-f:.]+\]|[a-z0-9.-]+)(?::\d{1,5})?(?:\/[\w.~/-]*)?$/i.exec(full);
  if (!text || full.length > 2_048 || !match || !URL.canParse(full) || /\/\.{1,2}(?:\/|$)/.test(full)) throw new Error(PLEASE);
  const url = new URL(full);
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const loopback = /(^|\.)localhost$/.test(host) || /^127\./.test(host) || host === "::1";
  if (loopback || hostAlias(host)) url.hostname = localHost(host, match[1], allowLocal);
  const strange = isIP(host)
    ? !isAllowedAddress(host) || (isIP(host) === 4 && match[1] !== host)
    : host.length > 253 || !host.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) || /^\d+$/.test(host) || /(^|\.)metadata(\.google\.internal)?$/.test(host);
  if (strange || url.port === "0") throw new Error(PLEASE);
  const base = url.href.replace(/\/+$/, "").replace(/\/(chat\/completions|models)$/, "");
  return new URL(base).pathname === "/" ? `${base}/v1` : base;
}

export const hostOf = (address: string): string => new URL(address).host;
