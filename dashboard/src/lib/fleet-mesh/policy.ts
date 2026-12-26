import { parseFleet } from "./model";
import type { FleetConfigs, FleetFinding, FleetNode, FleetPlan, FleetReport, FleetRoute } from "./types";

// Classify independently of the operator's label. Includes local inference,
// database listeners, connection poolers, Supabase internals and CLI stack.
const privatePorts = new Set([
  1234, 7860, 8000, 8188, 11434, 1433, 3306, 5432, 6379, 6432, 6543, 9042, 11211, 27017,
  4000, 5000, 5001, 5002, 5433, 7432, 8001, 8082, 8443, 8444, 9000, 9001, 9091, 9999,
  54320, 54321, 54322, 54323, 54324, 54325, 54326, 54327, 54328, 54329,
]);
const adminPorts = new Set([
  22, 2375, 2376, 3000, 3001, 3389, 5050, 5900, 6443, 8006, 8080, 8081,
  8888, 9090, 9200, 9443, 10250, 15672,
]);

function isPrivate(node: FleetNode, route: FleetRoute): boolean {
  return node.roles.includes("db") || node.roles.includes("local-ai")
    || route.kind === "db" || route.kind === "local-ai" || privatePorts.has(route.port)
    || /(?:^|[.-])(?:supabase|supavisor|postgrest|pgbouncer|postgres|redis|ollama|vllm|lm-studio|lmstudio)(?:[.-]|$)/.test(route.hostname);
}

function checkRoutes(plan: FleetPlan, nodes: Map<string, FleetNode>, findings: FleetFinding[]) {
  plan.routes.forEach((route, routeIndex) => {
    if (!route.public) return;
    const location = `${route.nodeId}:${route.port}`;
    const block = (code: string, reason: string) => findings.push({
      code, routeIndex, severity: "critical", message: `${location} · ${reason}`, fix: "Make this route private",
    });
    if (route.hostname.includes("*")) {
      block("wildcard-origin", "A wildcard routes unknown hostnames to this service.");
    }
    if (isPrivate(nodes.get(route.nodeId)!, route)) {
      block("public-private", "Database, internal stack and local AI endpoints must stay on the tailnet, even with Access.");
    }
    const admin = route.kind === "admin" || adminPorts.has(route.port)
      || /(?:^|[.-])(?:admin|dashboard|dokploy|switchyard|portainer|grafana|studio)(?:[.-]|$)/.test(route.hostname);
    if (admin && !route.access) {
      block("admin-access", "This administrative endpoint needs a Cloudflare Access application, team and audience.");
    }
    if (route.port === 22) block("ssh-origin", "SSH is reserved for tailnet administrators.");
    if (!route.tls) {
      const sensitive = admin || !!route.access;
      findings.push({
        code: sensitive ? "admin-tls" : "origin-tls", routeIndex,
        severity: sensitive ? "critical" : "warning",
        message: `${location} · HTTP does not verify the origin certificate. Configure HTTPS for the published hostname.`,
        fix: "Require HTTPS to the origin",
      });
    }
  });
}

function checkGrants(plan: FleetPlan, nodes: Map<string, FleetNode>, findings: FleetFinding[]) {
  plan.grants.forEach(({ from, to, port }, grantIndex) => {
    const block = (code: string, reason: string) => findings.push({
      code, grantIndex, severity: "critical",
      message: `${from} → ${to}:${port} · ${reason}`, fix: "Remove this grant",
    });
    if (from === "*" || to === "*" || port === "*") {
      return block("broad-grant", "Select one source, destination and TCP port. Wildcards can expose private services.");
    }
    const route = plan.routes.find((candidate) => candidate.nodeId === to && candidate.port === port);
    if (!route || from === to) return block("unused-grant", "Grant access only to a declared route on another node.");
    if (port === 22) return block("ssh-grant", "Only the administrator group may receive SSH access.");
    if (isPrivate(nodes.get(to)!, route)
      && (!nodes.get(from)!.roles.includes("app")
        || (from === plan.connectorId && plan.routes.some((entry) => entry.public)))) {
      block("private-grant", "Private data and AI services need a dedicated app client separate from the public connector.");
    }
  });
}

/** The only export path checks both schema and policy before assembling configuration. */
export function analyzeFleet(value: unknown): FleetReport {
  const plan = parseFleet(value);
  const nodes = new Map(plan.nodes.map((node) => [node.id, node]));
  const findings: FleetFinding[] = [];
  if (!plan.final404) findings.push({
    code: "missing-404", severity: "critical",
    message: "Unknown hosts must end at a 404 catch-all instead of reaching an origin.",
    fix: "Add the final 404 rule",
  });
  checkRoutes(plan, nodes, findings);
  checkGrants(plan, nodes, findings);
  return { plan, findings, configs: findings.some((item) => item.severity === "critical") ? null : render(plan, nodes) };
}

/** Re-check against the latest snapshot and never widen permissions as a repair. */
export function fixFleet(value: FleetPlan, finding: FleetFinding): FleetPlan {
  const { plan, findings } = analyzeFleet(value);
  const issue = findings.find((item) => item.code === finding.code && item.message === finding.message
    && item.routeIndex === finding.routeIndex && item.grantIndex === finding.grantIndex);
  if (!issue) return plan;
  if (issue.code === "missing-404") plan.final404 = true;
  else if (issue.grantIndex !== undefined) plan.grants.splice(issue.grantIndex, 1);
  else if (issue.routeIndex !== undefined) {
    const route = plan.routes[issue.routeIndex]!;
    if (issue.code === "admin-tls" || issue.code === "origin-tls") route.tls = true;
    else {
      route.public = false;
      route.hostname = "";
      delete route.access;
    }
  }
  return plan;
}

const tag = (id: string) => `tag:sy-${id}`;

function render(plan: FleetPlan, nodes: Map<string, FleetNode>): FleetConfigs {
  const published = plan.routes.filter((route) => route.public);
  const tags = plan.nodes.map((node) => tag(node.id));
  const admins = ["autogroup:admin"];
  const grants = [{ src: admins, dst: tags, ip: ["tcp:22"] }];
  const seen = new Set<string>();
  function grant(from: string, to: string, port: number) {
    const key = `${from}:${to}:${port}`;
    if (from === to || seen.has(key)) return;
    seen.add(key);
    grants.push({ src: [tag(from)], dst: [tag(to)], ip: [`tcp:${port}`] });
  }
  for (const { from, to, port } of plan.grants) {
    if (typeof port === "number") grant(from, to, port);
  }

  const ingress = ["ingress:"];
  for (const route of published) {
    const { hostname, nodeId, port, tls, access } = route;
    grant(plan.connectorId, nodeId, port);
    // Pin transport to the validated tailnet address. SNI verifies the public
    // name on that origin without resolving a user-provided DNS name.
    const url = `${tls ? "https" : "http"}://${nodes.get(nodeId)!.tailnetIp}:${port}`;
    ingress.push(`  - hostname: "${hostname}"`, `    service: "${url}"`);
    if (tls || access) ingress.push("    originRequest:");
    if (tls) ingress.push(`      originServerName: "${hostname}"`);
    if (access) ingress.push("      access:", "        required: true",
      `        teamName: "${access.teamName}"`, "        audTag:", `          - "${access.audTag}"`);
  }
  ingress.push('  - service: "http_status:404"');
  const connector = nodes.get(plan.connectorId)!;
  return {
    acl: JSON.stringify({
      tagOwners: Object.fromEntries(tags.map((name) => [name, admins])),
      acls: [], grants,
      ssh: [{ action: "check", src: admins, dst: tags, users: ["autogroup:nonroot"] }],
    }, null, 2),
    ingress: ingress.join("\n") + "\n",
    commands: setup(plan.nodes, connector, published),
    hints: [
      "Review the full policy in the Tailscale admin console. Preserve existing required access and remove overlapping allow-all rules. Keep a recovery session open.",
      "Enable MagicDNS in tailnet DNS settings. Sign in on each device and confirm the inventory matches its assigned IPv4 and hostname. Assign each tag to just one device.",
      "Bind private listeners to tailnet addresses and block external ports at the firewall. Verify the service behind each port. Enable Tailscale SSH on supported hosts only. Admins can use any non-root account, so narrow the SSH users list for privileged hosts.",
      ...(published.length ? [
        `On ${connector.id}, save the generated YAML as ingress.yml in a trusted directory and review it before enabling publication. Verify origin certificates and configure any Access applications with matching audiences and a restrictive allow policy first.`,
        "Run the setup on each node. To publish only after review, export SWITCHYARD_EXPOSE=yes on the connector before running it. Keep tunnel credentials private.",
      ] : ["Run the setup on each node. This fleet needs no public tunnel or DNS records."]),
    ],
  };
}

// Never run these commands. All substitutions are closed-schema DNS labels,
// DNS names or canonical IPv4 literals. A single pasted block can tag only the
// local device. Public DNS creation requires separate operator opt-in.
function setup(nodes: FleetNode[], connector: FleetNode, routes: FleetRoute[]): string[] {
  const commands = [
    "(", "set -eu", 'device_ip="$(tailscale ip -4)"', 'case "$device_ip" in',
    ...nodes.map((node) => `  '${node.tailnetIp}') tailscale up --advertise-tags='${tag(node.id)}' ;;`),
    "  *) echo 'No matching inventory address' >&2; exit 1 ;;", "esac",
  ];
  if (routes.length) {
    const tunnel = `sy-${connector.id}`;
    commands.push(
      `if [ "$device_ip" = '${connector.tailnetIp}' ] && [ "\${SWITCHYARD_EXPOSE:-}" = yes ]; then`,
      "  cloudflared tunnel --config ./ingress.yml ingress validate",
      "  cloudflared tunnel login",
      `  cloudflared tunnel create '${tunnel}'`,
      ...routes.map(({ hostname }) => `  cloudflared tunnel route dns '${tunnel}' '${hostname}'`),
      `  cloudflared tunnel --config ./ingress.yml run '${tunnel}'`,
      "fi",
    );
  }
  return [...commands, ")"];
}
