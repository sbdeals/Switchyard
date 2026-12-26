import { NODE_KINDS, NODE_ROLES, ROUTE_KINDS } from "./types";
import type { FleetGrant, FleetNode, FleetPlan, FleetRoute } from "./types";

/** Messages are safe to show at the API and CLI boundaries. Never include input. */
export class FleetInputError extends Error {}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new FleetInputError(message);
}

function fields(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  check(value !== null && typeof value === "object" && !Array.isArray(value)
    && [null, Object.prototype].includes(Object.getPrototypeOf(value))
    && Object.keys(value).every((key) => keys.includes(key))
    && keys.every((key) => key === "access" || Object.hasOwn(value, key)),
  "Use only the fields in the fleet inventory template.");
}

function list(value: unknown, min: number, max: number, message: string): unknown[] {
  check(Array.isArray(value) && value.length >= min && value.length <= max, message);
  // Materialize holes as undefined so validation also visits sparse entries.
  return Array.from(value);
}

function oneOf<T extends string>(value: unknown, options: readonly T[], message: string): T {
  const match = options.find((option) => option === value);
  check(match, message);
  return match;
}

function whole(value: unknown, min: number, max: number, message: string): number {
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max, message);
  return value;
}

function port(value: unknown) {
  return whole(value, 1, 65535, "Use a TCP port from 1 through 65535.");
}

function unique(values: string[], message: string) {
  check(values.length === new Set(values).size, message);
}

// Some token formats fit inside an otherwise valid DNS label. Check each
// label, including token prefixes embedded after a service name.
const tokenPattern = /(?:tskey-|xox[baprs]-|(?:^|-)sk-|gh[pousr]-|glpat-|github-pat-|sb-secret-|(?:pk|rk)-live-|eyj[a-z0-9-]{10}|(?:akia|asia)[a-z0-9]{16})/;

function label(value: unknown): value is string {
  return typeof value === "string" && value.length <= 63
    && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(value)
    && !tokenPattern.test(value);
}

function hostname(value: unknown, published: boolean): value is string {
  if (typeof value !== "string" || value.length > 253) return false;
  const labels = value.split(".");
  if (!labels.every(label)) return false;
  const suffix = labels.at(-1)!;
  if (/^(?:\d+|0x[0-9a-f]+)$/.test(suffix) || suffix === "localhost") return false;
  return !published || (labels.length >= 2 && /^[a-z]{2,}$/.test(suffix)
    && !["local", "localdomain", "internal", "test", "invalid", "arpa", "lan", "onion"].includes(suffix));
}

// Only device addresses can become origins. Exclude Tailscale's device-local
// interfaces and service networks (https://tailscale.com/docs/reference/reserved-ip-addresses).
function tailnetAddress(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 15 || value === "100.101.102.103") return false;
  const parts = value.split(".");
  if (parts.length !== 4 || parts[0] !== "100"
    || !parts.every((v) => /^(?:0|[1-9]\d{0,2})$/.test(v) && Number(v) <= 255)) return false;
  const b = Number(parts[1]), c = Number(parts[2]);
  return b >= 64 && b <= 127 && !(b === 100 && (c === 0 || c === 100))
    && !(b === 115 && (c === 92 || c === 93));
}

function heartbeat(value: unknown): value is string | null {
  if (value === null) return true;
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) return false;
  const date = new Date(value);
  // Some engines normalize February 30, hour 24, etc. instead of rejecting them.
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === value.slice(0, 19);
}

function parseNode(value: unknown): FleetNode {
  fields(value, ["id", "kind", "hostname", "tailnetIp", "roles", "cpu", "ramGB", "gpuCores", "lastSeen"]);
  const { id, hostname: name, tailnetIp, lastSeen } = value;
  check(label(id) && id.length <= 32, "Use a lowercase DNS label of at most 32 characters for each node ID.");
  check(hostname(name, false), "Use a lowercase node hostname without a scheme, IP address, path or port.");
  check(tailnetAddress(tailnetIp), "Use an assigned, non-reserved Tailscale IPv4 address in 100.64.0.0/10.");
  check(heartbeat(lastSeen), "Use a UTC timestamp ending in Z or null for each heartbeat.");
  const roles = list(value.roles, 1, NODE_ROLES.length, "Choose one to four node roles.")
    .map((role) => oneOf(role, NODE_ROLES, "Use a recognized node role."));
  unique(roles, "Select each role only once per node.");
  return {
    id, hostname: name, tailnetIp, roles, lastSeen,
    kind: oneOf(value.kind, NODE_KINDS, "Use a recognized host type."),
    cpu: whole(value.cpu, 1, 1024, "Enter 1 to 1024 CPU cores."),
    ramGB: whole(value.ramGB, 1, 65536, "Enter 1 to 65536 GB of RAM."),
    gpuCores: whole(value.gpuCores, 0, 65536, "Enter 0 to 65536 GPU cores."),
  };
}

function parseRoute(value: unknown, ids: Set<string>): FleetRoute {
  fields(value, ["nodeId", "kind", "port", "public", "hostname", "tls", "access"]);
  const { nodeId, hostname: name, tls, access } = value;
  check(typeof nodeId === "string" && ids.has(nodeId), "Each route must target a node in this fleet.");
  check(typeof value.public === "boolean" && typeof tls === "boolean", "Choose a visibility and TLS setting for each route.");
  check(typeof name === "string" && (value.public
    ? name === "*" || hostname(name.startsWith("*.") ? name.slice(2) : name, true)
    : name === ""), "Enter a lowercase public DNS name or leave the hostname empty for private routes.");
  const route: FleetRoute = {
    nodeId, hostname: name, public: value.public, tls, port: port(value.port),
    kind: oneOf(value.kind, ROUTE_KINDS, "Use a recognized route kind."),
  };
  if (access !== undefined) {
    fields(access, ["teamName", "audTag"]);
    const { teamName, audTag } = access;
    check(value.public && label(teamName) && typeof audTag === "string" && /^[0-9a-f]{64}$/.test(audTag),
      "For Access, use a public route, a lowercase team name and a 64-character hexadecimal application audience.");
    route.access = { teamName, audTag };
  }
  return route;
}

function parseGrant(value: unknown, ids: Set<string>): FleetGrant {
  fields(value, ["from", "to", "port"]);
  const { from, to } = value;
  check(typeof from === "string" && (from === "*" || ids.has(from))
    && typeof to === "string" && (to === "*" || ids.has(to)),
  "Each grant must reference nodes in this fleet.");
  return { from, to, port: value.port === "*" ? "*" : port(value.port) };
}

/** Reconstruct a closed, bounded schema before persistence, display or export. */
export function parseFleet(value: unknown): FleetPlan {
  fields(value, ["nodes", "connectorId", "routes", "grants", "final404"]);
  const nodes = list(value.nodes, 1, 64, "Use 1 to 64 nodes.").map(parseNode);
  unique(nodes.map((node) => node.id), "Node IDs must be unique.");
  unique(nodes.map((node) => node.hostname), "Node hostnames must be unique.");
  unique(nodes.map((node) => node.tailnetIp), "Tailnet addresses must be unique.");
  const ids = new Set(nodes.map((node) => node.id));
  const { connectorId, final404 } = value;
  check(typeof connectorId === "string" && nodes.some((node) => node.id === connectorId && node.roles.includes("edge")),
    "Select an edge node as the tunnel connector.");
  check(typeof final404 === "boolean", "Specify whether ingress ends with an HTTP 404 rule.");
  const routes = list(value.routes, 0, 128, "Use at most 128 routes.").map((route) => parseRoute(route, ids));
  unique(routes.map((route) => `${route.nodeId}:${route.port}`), "Define one route per node and port.");
  unique(routes.filter((route) => route.public).map((route) => route.hostname), "Public hostnames must be unique.");
  const grants = list(value.grants, 0, 128, "Use at most 128 grants.").map((grant) => parseGrant(grant, ids));
  return { nodes, connectorId, routes, grants, final404 };
}

export function nodeHealth(node: FleetNode, now = Date.now()): "online" | "stale" | "offline" | "unknown" {
  if (!node.lastSeen) return "unknown";
  const age = now - Date.parse(node.lastSeen);
  if (!Number.isFinite(age) || age < -60_000) return "unknown";
  return age < 120_000 ? "online" : age < 600_000 ? "stale" : "offline";
}
