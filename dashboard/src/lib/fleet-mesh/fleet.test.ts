import { spawnSync } from "node:child_process";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";
import {
  analyzeFleet, fixFleet, FleetInputError, NODE_KINDS, NODE_ROLES, nodeHealth, parseFleet,
  sampleFleet, type FleetPlan,
} from "./index";

const now = Date.UTC(2026, 2, 7);
const hybrid = () => sampleFleet("hybrid", now);
const access = { teamName: "workshop", audTag: "1".repeat(64) };

describe("fleet inventory", () => {
  it("starts with fresh editable hybrid and private inventories", () => {
    const fleet = hybrid();
    expect(fleet.nodes.map(node => node.kind).sort()).toEqual([...NODE_KINDS].sort());
    expect(fleet.nodes.flatMap(node => node.roles).sort()).toEqual([...NODE_ROLES].sort());
    expect(fleet.nodes.find(node => node.kind === "mac-mini")?.gpuCores).toBeGreaterThan(0);
    fleet.nodes[0].roles.push("db");
    expect(hybrid().nodes[0].roles).toEqual(["edge"]);
    expect(sampleFleet("homelab", now).routes.every(route => !route.public)).toBe(true);
  });

  it("distinguishes fresh, stale, offline, and unrecorded heartbeats at the boundaries", () => {
    const node = hybrid().nodes[0];
    const status = (age: number) => nodeHealth({ ...node, lastSeen: new Date(now - age).toISOString() }, now);
    expect(status(119_999)).toBe("online");
    expect(status(120_000)).toBe("stale");
    expect(status(599_999)).toBe("stale");
    expect(status(600_000)).toBe("offline");
    expect(nodeHealth({ ...node, lastSeen: null }, now)).toBe("unknown");
  });

  it("restricts network targets to unambiguous tailnet IPv4 addresses", () => {
    const plan = hybrid();
    for (const ip of ["100.64.0.1", "100.127.255.254"]) {
      plan.nodes[1].tailnetIp = ip;
      expect(parseFleet(plan).nodes[1].tailnetIp).toBe(ip);
    }
    for (const ip of [
      "100.63.255.255", "100.128.0.1", "100.64.00.1", "100.64.256.1", "100.64.1", "0x64.64.0.1",
      "169.254.169.254", "::1", "100.64.0.1/32", "100.64.0.1:80", "100.64.0.1@127.0.0.1",
      "100.100.100.100", "100.100.0.1", "100.115.92.5", "100.115.93.1", "100.101.102.103",
    ]) {
      plan.nodes[1].tailnetIp = ip;
      expect(() => analyzeFleet(plan), ip).toThrow(FleetInputError);
    }
  });

  it("rejects malformed inventory, invalid capacity and ambiguous references", () => {
    const plan = hybrid();
    const [edge, web] = plan.nodes;
    for (const override of [
      { cpu: 0 }, { cpu: 1.5 }, { cpu: 1025 }, { ramGB: "1" }, { ramGB: 65537 },
      { gpuCores: -1 }, { gpuCores: Infinity }, { lastSeen: "yesterday" },
      { lastSeen: "2025-02-29T01:02:03Z" }, { roles: [] }, { roles: ["app", "app"] },
      { roles: ["superuser"] }, { kind: "unknown" }, { id: edge.id }, { hostname: edge.hostname },
      { tailnetIp: edge.tailnetIp }, { id: "x".repeat(33) },
    ]) {
      const nodes = [edge, { ...web, ...override }, ...plan.nodes.slice(2)];
      expect(() => parseFleet({ ...plan, nodes }), JSON.stringify(override)).toThrow(FleetInputError);
    }
    const [route] = plan.routes;
    for (const override of [
      { nodes: [] }, { connectorId: web.id }, { connectorId: "missing" }, { final404: 1 },
      { routes: [{ ...route, nodeId: "missing" }] }, { grants: [{ from: "missing", to: web.id, port: 80 }] },
      { routes: [route, { ...route, port: 8443 }] },
      { routes: [route, { ...route, kind: "db", public: false, hostname: "" }] },
    ]) expect(() => parseFleet({ ...plan, ...override })).toThrow(FleetInputError);
  });

  it("caps collection sizes even when each member is valid", () => {
    const plan = hybrid();
    const nodes = Array.from({ length: 65 }, (_, i) => ({
      ...plan.nodes[0], id: `n${i}`, hostname: `n${i}`, tailnetIp: `100.85.1.${i + 1}`,
    }));
    const mesh = { nodes, connectorId: nodes[0].id, routes: [], grants: [], final404: true };
    expect(() => parseFleet(mesh)).toThrow(FleetInputError);
    expect(parseFleet({ ...mesh, nodes: nodes.slice(0, 64) }).nodes).toHaveLength(64);
    const routes = Array.from({ length: 129 }, (_, i) => ({ ...plan.routes[1], port: 12000 + i }));
    const grants = routes.map(({ port }) => ({ ...plan.grants[0], port }));
    expect(() => parseFleet({ ...plan, routes })).toThrow(FleetInputError);
    expect(() => parseFleet({ ...plan, grants })).toThrow(FleetInputError);
  });

  it("requires exact TCP ports in both route and grant input", () => {
    const plan = hybrid();
    for (const port of [0, -1, 0.5, 65536, NaN, "80", "80-443", "80/udp", true, null]) {
      expect(() => parseFleet({ ...plan, routes: [{ ...plan.routes[0], port }] })).toThrow(FleetInputError);
      expect(() => parseFleet({ ...plan, grants: [{ ...plan.grants[0], port }] })).toThrow(FleetInputError);
    }
  });

  it("rejects DNS-shaped credentials before including them in a plan or script", () => {
    for (const value of [
      "sk-canary", "sk-ant-canary", "edge-tskey-auth-canary", "glpat-canary", "sb-secret-canary",
      "xoxb-canary", "github-pat-canary", "eyjhbgcioi-canary", "akia1234567890abcdef",
    ]) {
      const plan = hybrid();
      const [route] = plan.routes;
      for (const input of [
        { ...plan, routes: [{ ...route, hostname: `api.${value}.example.com` }] },
        { ...plan, routes: [{ ...route, access: { ...access, teamName: value } }] },
        { ...plan, nodes: [{ ...plan.nodes[0], hostname: value }, ...plan.nodes.slice(1)] },
        { ...plan, nodes: [...plan.nodes, { ...plan.nodes[0], id: value, tailnetIp: "100.84.12.5", hostname: "task-runner" }] },
      ]) {
        expect(() => analyzeFleet(input)).toThrow(FleetInputError);
        expect(() => analyzeFleet(input)).not.toThrow(value);
      }
    }
    const plan = hybrid();
    plan.nodes[0].hostname = "task-runner";
    expect(parseFleet(plan).nodes[0].hostname).toBe("task-runner");
  });

  it("rejects command, YAML, URL and option syntax before rendering or echoing user input", () => {
    const plan = hybrid();
    const [route] = plan.routes;
    const [edge] = plan.nodes;
    for (const value of [
      "-secret", "secret\nservice: http_status:200", "secret;id", "$(secret)", "`secret`",
      "https://secret.example.com", "secret@foo.example.com", "secret.example.com?q=1",
      "secret.example.com:443", "secret.example.com\u0000", "secret/**",
    ]) {
      for (const candidate of [
        { ...plan, connectorId: value, nodes: [{ ...edge, id: value }, ...plan.nodes.slice(1)] },
        { ...plan, nodes: [{ ...edge, hostname: value }, ...plan.nodes.slice(1)] },
        { ...plan, routes: [{ ...route, hostname: value }] },
        { ...plan, routes: [{ ...route, access: { ...access, teamName: value } }] },
        { ...plan, routes: [{ ...route, access: { ...access, audTag: value } }] },
      ]) {
        expect(() => analyzeFleet(candidate)).toThrow(FleetInputError);
        expect(() => analyzeFleet(candidate)).not.toThrow(/secret/);
      }
    }
    for (const hostname of ["localhost", "127.0.0.1", "127.1", "box.local", "box.internal", "a..com"]) {
      expect(() => parseFleet({ ...plan, routes: [{ ...route, hostname }] })).toThrow(FleetInputError);
    }
  });
});

function blocked(plan: FleetPlan, code: string) {
  const report = analyzeFleet(plan);
  expect(report.configs).toBeNull();
  const issue = report.findings.find(finding => finding.code === code);
  expect(issue).toMatchObject({ severity: "critical", message: expect.stringMatching(/\S/), fix: expect.stringMatching(/\S/) });
  return issue!;
}

describe("fleet policy", () => {
  it.each([11434, 8000, 1234, 5432, 6379, 6543, 4000, 5000, 8443, 9999, 54321, 54322, 54323])(
    "recognizes sensitive port %i even when called a gated web app",
    port => {
      const plan = hybrid();
      plan.routes[0] = { ...plan.routes[0], port, access };
      const issue = blocked(plan, "public-private");
      expect(issue.routeIndex).toBe(0);
      expect(fixFleet(plan, issue).routes[0]).toMatchObject({ public: false, hostname: "" });
    },
  );

  it.each(["db", "local-ai"] as const)("blocks custom-port %s routes based on either service kind or node roles", kind => {
    const plan = hybrid();
    plan.routes[0] = { ...plan.routes[0], kind, port: 45001 };
    blocked(plan, "public-private");
    plan.routes[0].kind = "web";
    plan.nodes[1].roles.push(kind);
    blocked(plan, "public-private");
  });

  it("protects identifiable database and AI hostnames even on a web port", () => {
    for (const hostname of ["supabase.example.com", "ollama.example.com", "vllm-prod.example.com"]) {
      const plan = hybrid();
      plan.routes[0].hostname = hostname;
      blocked(plan, "public-private");
    }
  });

  it("requires TLS and a real Access policy independently for admin apps", () => {
    const plan = hybrid();
    const route = plan.routes[0];
    route.kind = "admin";
    blocked(plan, "admin-access");
    route.access = access;
    route.tls = false;
    blocked(plan, "admin-tls");
    route.kind = "web";
    route.port = 3001;
    delete route.access;
    blocked(plan, "admin-access");
  });

  it("rejects wildcard routes and broad or unnecessary grants", () => {
    const plan = hybrid();
    for (const hostname of ["*", "*.example.com"]) {
      plan.routes[0].hostname = hostname;
      blocked(plan, "wildcard-origin");
    }
    plan.routes[0].hostname = "app.example.com";
    for (const override of [{ from: "*" }, { to: "*" }, { port: "*" }] as const) {
      plan.grants = [{ ...hybrid().grants[0], ...override }];
      blocked(plan, "broad-grant");
    }
    plan.grants = [{ from: "edge", to: "postgres", port: 5432 }];
    blocked(plan, "private-grant");
  });

  it("recovers a broken plan with guided fixes without mutating the original", () => {
    const original = sampleFleet("unsafe", now);
    const issue = blocked(original, "missing-404");
    let report = analyzeFleet(fixFleet(original, issue));
    expect(report.plan.final404).toBe(true);
    // Re-evaluate after each fix because removing a route or grant can change indices.
    for (let i = 0; i < 16 && report.findings.length; i++) {
      const next = fixFleet(report.plan, report.findings[0]);
      expect(next).not.toEqual(report.plan);
      report = analyzeFleet(next);
    }
    expect(report.findings).toEqual([]);
    expect(report.configs).not.toBeNull();
    expect(original).toEqual(sampleFleet("unsafe", now));
  });
});

describe("fleet exports", () => {
  it("round-trips an ACL with only the connector path, explicit TCP grants and admin SSH", () => {
    const plan = hybrid();
    const { configs } = analyzeFleet(plan);
    const acl = JSON.parse(configs!.acl);
    const tags = plan.nodes.map(node => `tag:sy-${node.id}`);
    expect(acl.tagOwners).toEqual(Object.fromEntries(tags.map(tag => [tag, ["autogroup:admin"]])));
    expect(acl.acls ?? []).toEqual([]);
    expect(acl.grants).toHaveLength(4);
    expect(acl.grants).toEqual(expect.arrayContaining([
      { src: ["tag:sy-edge"], dst: ["tag:sy-web"], ip: ["tcp:443"] },
      { src: ["tag:sy-web"], dst: ["tag:sy-mini"], ip: ["tcp:11434"] },
      { src: ["tag:sy-web"], dst: ["tag:sy-postgres"], ip: ["tcp:5432"] },
      { src: ["autogroup:admin"], dst: expect.arrayContaining(tags), ip: ["tcp:22"] },
    ]));
    expect(acl.ssh).toEqual([{
      action: "check", src: ["autogroup:admin"], dst: expect.arrayContaining(tags),
      users: ["autogroup:nonroot"],
    }]);
    expect(configs!.hints.join(" ")).toMatch(/MagicDNS/i);
  });

  it("constrains ingress to explicit public origins, Access audience and final 404", () => {
    const plan = hybrid();
    plan.routes[0] = { ...plan.routes[0], kind: "admin", access };
    const { configs } = analyzeFleet(plan);
    const yaml = load(configs!.ingress);
    expect(yaml).toMatchObject({ ingress: [
      {
        hostname: "app.example.com",
        service: `https://${plan.nodes[1].tailnetIp}:443`,
        originRequest: { access: { required: true, teamName: "workshop", audTag: [access.audTag] } },
      },
      { service: "http_status:404" },
    ] });
    expect(configs!.ingress).not.toMatch(/noTLSVerify|11434|5432/);
    const privateOnly = analyzeFleet(sampleFleet("homelab", now));
    expect(load(privateOnly.configs!.ingress)).toEqual({ ingress: [{ service: "http_status:404" }] });
    expect(privateOnly.configs!.commands.join("\n")).not.toContain("route dns");
  });

  it("produces valid shell syntax with no embedded auth secrets or private DNS routes", () => {
    const { configs } = analyzeFleet(hybrid());
    const script = configs!.commands.join("\n");
    expect(script).toContain("tailscale");
    expect(script).toContain("cloudflared");
    expect(script).toContain("app.example.com");
    expect(script).toContain("SWITCHYARD_EXPOSE");
    expect(script).not.toMatch(/tskey-|--auth-?key|--token|11434|5432/);
    // Parse only. No binaries from the generated setup instructions are run.
    const result = spawnSync("/bin/sh", ["-n", "-c", script], {
      encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"],
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
  });
});
