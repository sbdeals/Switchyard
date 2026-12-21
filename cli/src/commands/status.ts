import {
  dokployBaseUrl,
  HTTP_LOGS_CONTAINER_DIR,
  HTTP_LOGS_CONTAINER_PATH,
  isUserConfig,
  LEGACY_HTTP_LOGS_SOURCE,
  loadConfig,
} from "../core/config.js";
import { containerPortBinding, dashboardBindingUrl, docker, probeDocker } from "../core/docker.js";
import { UserError } from "../core/errors.js";
import { pc } from "../core/prompts.js";
import { servicePublishedPort } from "../core/swarm.js";
import { CONTAINER_NAME } from "../core/switchyard-container.js";
import { connectDeployClient } from "./deploy.js";

/** Require both the running reader and its narrowly scoped read-only bind. */
export function inspectHttpLogsEnabled(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const inspected = value as {
    State?: { Running?: unknown };
    Config?: { Env?: unknown };
    Mounts?: unknown;
  };
  if (inspected.State?.Running !== true || !Array.isArray(inspected.Config?.Env) || !Array.isArray(inspected.Mounts)) return false;
  const env = new Map(inspected.Config.Env.flatMap((entry: unknown) => {
    if (typeof entry !== "string") return [];
    const split = entry.indexOf("=");
    return split < 0 ? [] : [[entry.slice(0, split), entry.slice(split + 1)] as const];
  }));
  if (env.get("SWITCHYARD_NETWORK_LOGS") !== "1" || env.get("SWITCHYARD_NETWORK_LOGS_PATH") !== HTTP_LOGS_CONTAINER_PATH) return false;
  return inspected.Mounts.some((value: unknown) => {
    if (!value || typeof value !== "object") return false;
    const mount = value as { Type?: unknown; Source?: unknown; Destination?: unknown; RW?: unknown };
    return mount.Type === "bind" && mount.RW === false && (
      (mount.Source === "/etc/dokploy/traefik/dynamic/switchyard-access" && mount.Destination === HTTP_LOGS_CONTAINER_DIR)
      || (mount.Source === LEGACY_HTTP_LOGS_SOURCE && mount.Destination === HTTP_LOGS_CONTAINER_PATH)
    );
  });
}

export async function statusCommand(): Promise<void> {
  const { config: cfg, path, existed } = loadConfig();
  const println = console.log;

  println(pc.bold("switchyard status"));
  const up = process.platform === "linux" ? "sudo switchyard up" : "switchyard up";
  println(`  config: ${path}${existed ? "" : pc.dim(` (not created yet — use \`switchyard config set\` for client access or \`${up}\` for host setup)`)}`);
  println("");

  if (cfg.dokployUrl) {
    const client = await connectDeployClient(cfg, path);
    const projects = await client.request<unknown>("project.all");
    if (!Array.isArray(projects)) throw new UserError("Dokploy returned an invalid project list.");
    println(pc.bold("Dokploy"));
    println(`  Connected and authenticated (${projects.length} project${projects.length === 1 ? "" : "s"}).`);
    println(`  URL: ${dokployBaseUrl(cfg)}`);
    return;
  }

  const { availability: avail, hint } = await probeDocker();
  if (avail !== "ok") {
    println(pc.red(hint ?? (avail === "no-cli" ? "Docker CLI not found." : "Docker daemon not reachable.")));
    if (!hint) println("Run `switchyard up` to bring the stack up. For API-only access, set dokployUrl, adminEmail and adminPassword with `switchyard config set <key> <value> --no-restart`.");
    println("  HTTP logs: unavailable (Docker cannot be inspected)");
    process.exitCode = 1;
    return;
  }

  const services = await docker([
    "service",
    "ls",
    "--filter",
    "name=dokploy",
    "--format",
    "table {{.Name}}\t{{.Replicas}}\t{{.Image}}\t{{.Ports}}",
  ]);
  println(pc.bold("Dokploy services"));
  println(services.code === 0 && services.stdout.trim() ? services.stdout.trimEnd() : pc.dim("  (none — not installed)"));
  println("");

  const container = await docker([
    "ps",
    "--all",
    "--filter",
    `name=^/${CONTAINER_NAME}$`,
    "--format",
    "table {{.Names}}\t{{.Status}}\t{{.Image}}\t{{.Ports}}",
  ]);
  println(pc.bold("Switchyard container"));
  println(container.code === 0 && container.stdout.split("\n").length > 1 ? container.stdout.trimEnd() : pc.dim("  (not created)"));
  const details = await docker([
    "inspect", CONTAINER_NAME, "--format",
    '{"State":{"Running":{{json .State.Running}}},"Config":{"Env":{{json .Config.Env}}},"Mounts":{{json .Mounts}}}',
  ]);
  let httpLogsEnabled = false;
  try {
    if (details.code === 0) httpLogsEnabled = inspectHttpLogsEnabled(JSON.parse(details.stdout));
  } catch {
    // Missing/malformed inspect output cannot confirm a running reader.
  }
  const desired = cfg.httpLogs && Boolean(cfg.httpLogsSource);
  println(`  HTTP logs: ${httpLogsEnabled ? "on" : "off"}${desired !== httpLogsEnabled ? " (run `switchyard up` to apply the saved configuration)" : ""}`);
  println("");

  const [dokployBinding, dashboardBinding] = await Promise.all([
    servicePublishedPort("dokploy"),
    containerPortBinding(CONTAINER_NAME, 3001),
  ]);
  const hostConfig = existed && !isUserConfig(path);
  const dokployPort = dokployBinding?.PublishedPort ?? (hostConfig ? cfg.dokployPort : undefined);
  const dashboardUrl = dashboardBinding ? dashboardBindingUrl(dashboardBinding) : hostConfig ? `http://127.0.0.1:${cfg.dashboardPort}` : undefined;
  const exposed = dashboardBinding ? ["", "0.0.0.0", "::"].includes(dashboardBinding.host) : hostConfig && cfg.expose;
  println(pc.bold("URLs"));
  println(`  Dokploy     ${dokployPort ? `http://localhost:${dokployPort}` : "(port unavailable)"}`);
  println(`  Switchyard  ${dashboardUrl ?? "(port unavailable)"}${exposed ? pc.yellow("  (exposed on all interfaces!)") : ""}`);
}
