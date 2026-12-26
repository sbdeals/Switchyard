export const FLEET_PRESETS = ["hybrid", "homelab", "unsafe"] as const;
export const NODE_KINDS = ["mac-mini", "linux-vps", "home-server", "docker-host"] as const;
export const NODE_ROLES = ["app", "db", "local-ai", "edge"] as const;
export const ROUTE_KINDS = ["web", "admin", "db", "local-ai"] as const;

export type FleetPreset = typeof FLEET_PRESETS[number];
export type NodeRole = typeof NODE_ROLES[number];
export interface FleetNode {
  id: string;
  kind: typeof NODE_KINDS[number];
  hostname: string;
  tailnetIp: string;
  roles: NodeRole[];
  cpu: number;
  ramGB: number;
  gpuCores: number;
  /** ISO UTC timestamp, or null when no heartbeat has been recorded. */
  lastSeen: string | null;
}

export interface FleetRoute {
  nodeId: string;
  kind: typeof ROUTE_KINDS[number];
  port: number;
  public: boolean;
  /** Public DNS name. Empty for private routes. */
  hostname: string;
  /** Use HTTPS to the origin, with certificate validation enabled. */
  tls: boolean;
  /** Access application audience is a public identifier, never a token. */
  access?: { teamName: string; audTag: string };
}

export interface FleetGrant {
  from: string;
  to: string;
  port: number | "*";
}

export interface FleetPlan {
  nodes: FleetNode[];
  connectorId: string;
  routes: FleetRoute[];
  grants: FleetGrant[];
  final404: boolean;
}

export interface FleetFinding {
  code: string;
  severity: "critical" | "warning";
  message: string;
  fix: string;
  routeIndex?: number;
  grantIndex?: number;
}

export interface FleetConfigs {
  /** Complete JSON policy file. */
  acl: string;
  /** YAML ingress config. */
  ingress: string;
  commands: string[];
  hints: string[];
}

export interface FleetReport {
  plan: FleetPlan;
  findings: FleetFinding[];
  /** Exports are withheld on any critical violation. */
  configs: FleetConfigs | null;
}
