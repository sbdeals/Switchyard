import { FleetInputError } from "./model";
import type { FleetPlan, FleetPreset } from "./types";

function hybrid(now: number): FleetPlan {
  return {
    nodes: [
      {
        id: "edge", kind: "linux-vps", hostname: "lon-edge", tailnetIp: "100.84.12.1",
        roles: ["edge"], cpu: 2, ramGB: 4, gpuCores: 0, lastSeen: new Date(now - 8_000).toISOString(),
      },
      {
        id: "web", kind: "docker-host", hostname: "web-01", tailnetIp: "100.84.12.2",
        roles: ["app"], cpu: 8, ramGB: 16, gpuCores: 0, lastSeen: new Date(now - 15_000).toISOString(),
      },
      {
        id: "mini", kind: "mac-mini", hostname: "mini-m4-pro", tailnetIp: "100.84.12.3",
        roles: ["local-ai"], cpu: 14, ramGB: 48, gpuCores: 20, lastSeen: new Date(now - 185_000).toISOString(),
      },
      {
        id: "postgres", kind: "home-server", hostname: "storage-01", tailnetIp: "100.84.12.4",
        roles: ["db"], cpu: 8, ramGB: 32, gpuCores: 0, lastSeen: new Date(now - 24_000).toISOString(),
      },
    ],
    connectorId: "edge",
    routes: [
      { nodeId: "web", kind: "web", port: 443, public: true, hostname: "app.example.com", tls: true },
      { nodeId: "mini", kind: "local-ai", port: 11434, public: false, hostname: "", tls: false },
      { nodeId: "postgres", kind: "db", port: 5432, public: false, hostname: "", tls: false },
    ],
    grants: [
      { from: "web", to: "mini", port: 11434 },
      { from: "web", to: "postgres", port: 5432 },
    ],
    final404: true,
  };
}

function homelab(now: number): FleetPlan {
  return {
    nodes: [
      {
        id: "hub", kind: "home-server", hostname: "lab-hub", tailnetIp: "100.71.8.10",
        roles: ["edge", "app"], cpu: 4, ramGB: 16, gpuCores: 0, lastSeen: new Date(now - 5_000).toISOString(),
      },
      {
        id: "cache", kind: "docker-host", hostname: "lab-cache", tailnetIp: "100.71.8.11",
        roles: ["db"], cpu: 2, ramGB: 8, gpuCores: 0, lastSeen: null,
      },
      {
        id: "studio", kind: "mac-mini", hostname: "lab-mini-m2", tailnetIp: "100.71.8.12",
        roles: ["local-ai"], cpu: 8, ramGB: 24, gpuCores: 10, lastSeen: new Date(now - 900_000).toISOString(),
      },
    ],
    connectorId: "hub",
    routes: [
      { nodeId: "hub", kind: "web", port: 8080, public: false, hostname: "", tls: false },
      { nodeId: "cache", kind: "db", port: 6379, public: false, hostname: "", tls: false },
      { nodeId: "studio", kind: "local-ai", port: 1234, public: false, hostname: "", tls: false },
    ],
    grants: [
      { from: "hub", to: "cache", port: 6379 },
      { from: "hub", to: "studio", port: 1234 },
    ],
    final404: true,
  };
}

/** Each call returns a fresh, editable inventory. No real hosts are queried. */
export function sampleFleet(preset: FleetPreset = "hybrid", now = Date.now()): FleetPlan {
  switch (preset) {
    case "hybrid": return hybrid(now);
    case "homelab": return homelab(now);
    case "unsafe": {
      const plan = hybrid(now);
      plan.routes = plan.routes.map((route) => ({
        ...route, public: true, hostname: route.kind === "web" ? "*.example.com" : `${route.nodeId}.example.com`,
      }));
      plan.routes.push({ nodeId: "web", kind: "admin", port: 3001, public: true, hostname: "admin.example.com", tls: false });
      plan.grants.push({ from: "*", to: "postgres", port: "*" });
      plan.final404 = false;
      return plan;
    }
    default: throw new FleetInputError("Unknown fleet preset.");
  }
}
