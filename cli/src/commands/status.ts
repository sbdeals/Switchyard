import { dokployBaseUrl, isUserConfig, loadConfig } from "../core/config.js";
import { containerPortBinding, dashboardBindingUrl, docker, probeDocker } from "../core/docker.js";
import { UserError } from "../core/errors.js";
import { pc } from "../core/prompts.js";
import { servicePublishedPort } from "../core/swarm.js";
import { CONTAINER_NAME } from "../core/switchyard-container.js";
import { connectDeployClient } from "./deploy.js";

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
