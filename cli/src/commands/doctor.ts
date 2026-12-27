import { existsSync } from "node:fs";

import { configPath, isLocalDokployEndpoint, isUserConfig, loadConfig } from "../core/config.js";
import { containerPortBinding, dashboardBindingUrl, docker, probeDocker } from "../core/docker.js";
import { httpReady } from "../core/dokploy-api.js";
import { pc } from "../core/prompts.js";
import { serviceExists, servicePublishedPort } from "../core/swarm.js";
import { CONTAINER_NAME } from "../core/switchyard-container.js";
import { CLI_VERSION } from "../version.js";
import { agents, agentVersion } from "./agent.js";

type Level = "ok" | "warn" | "fail";

function print(level: Level, label: string, detail: string): void {
  const tag =
    level === "ok" ? pc.green("[ ok ]") : level === "warn" ? pc.yellow("[warn]") : pc.red("[FAIL]");
  console.log(`${tag} ${label.padEnd(22)} ${detail}`);
}

/** Read-only, cross-platform prerequisite and stack health check. */
export async function doctorCommand(): Promise<void> {
  console.log(pc.bold(`switchyard doctor (v${CLI_VERSION}, ${process.platform})`));
  let failures = 0;
  const fail = (label: string, detail: string): void => {
    failures++;
    print("fail", label, detail);
  };

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (nodeMajor >= 20) print("ok", "node", `v${process.versions.node}`);
  else fail("node", `v${process.versions.node} — need 20+`);

  // Swarm support is the real requirement, not Docker Desktop — probeDocker()
  // also accepts OrbStack/Colima on macOS.
  const probe = await probeDocker();
  const avail = probe.availability;
  if (probe.engine) print("ok", "docker engine", probe.engine);
  if (avail === "no-cli") {
    fail("docker CLI", probe.hint ?? "not found on PATH");
  } else {
    const client = await docker(["version", "--format", "{{.Client.Version}}"]);
    print("ok", "docker CLI", client.stdout.trim() || "present");
    if (avail === "no-daemon") {
      fail("docker daemon", probe.hint ?? "not reachable (start Docker / run `switchyard up`)");
    } else {
      const server = await docker(["version", "--format", "{{.Server.Version}}"]);
      print("ok", "docker daemon", server.stdout.trim());

      const swarm = await docker(["info", "--format", "{{ .Swarm.LocalNodeState }}"]);
      const state = swarm.stdout.trim();
      if (state === "active") print("ok", "swarm", "active");
      else print("warn", "swarm", `${state || "unknown"} — \`switchyard up\` initializes it`);

      if (await serviceExists("dokploy")) {
        const pub = await servicePublishedPort("dokploy");
        const port = pub?.PublishedPort;
        if (port) {
          print("ok", "dokploy port", `published on :${port} (${pub!.PublishMode})`);
          const answers = await httpReady(`http://localhost:${port}`);
          if (answers) print("ok", "dokploy http", `http://localhost:${port} answers`);
          else fail("dokploy http", `no answer on http://localhost:${port}`);
        } else {
          print("warn", "dokploy service", "registered with no verified published port. Runtime unverified.");
        }
        // Traefik serves every site. On older Linux installs it's a service, on Windows and a Mac there is none.
        const traefik = await docker(["container", "inspect", "dokploy-traefik", "--format", "{{.State.Status}}"]);
        const traefikState = traefik.stdout.trim();
        if (traefikState === "running") print("ok", "traefik", "running, serves your sites");
        else if (process.platform === "linux" && !loadConfig().config.skipTraefik && !(await serviceExists("dokploy-traefik"))) {
          if (/^(created|exited)$/.test(traefikState)) fail("traefik", "stopped, so your sites can't be reached — `switchyard up` starts it");
          else if (traefikState) fail("traefik", `container is ${traefikState}, so your sites can't be reached — docker logs dokploy-traefik`);
          else print("warn", "traefik", "not there, so your sites can't be reached, unless another program serves them — `switchyard up` starts it");
        }
      } else {
        print("warn", "dokploy service", "not deployed — run `switchyard up`");
      }

      const container = await docker(["container", "inspect", CONTAINER_NAME, "--format", "{{ .State.Status }}"]);
      if (container.code === 0) {
        const running = container.stdout.trim() === "running";
        if (running) {
          const binding = await containerPortBinding(CONTAINER_NAME, 3001);
          let dashboardUrl = binding && dashboardBindingUrl(binding);
          if (!dashboardUrl && !isUserConfig(configPath())) {
            const loaded = loadConfig();
            if (loaded.existed && isLocalDokployEndpoint(loaded.config)) {
              dashboardUrl = `http://127.0.0.1:${loaded.config.dashboardPort}`;
            }
          }
          if (!dashboardUrl) {
            print("warn", "switchyard", "running, but the dashboard's published port could not be determined");
          } else {
            try {
              const res = await fetch(`${dashboardUrl}/api/health`, {
                redirect: "manual",
                signal: AbortSignal.timeout(4000),
              });
              if (res.ok) print("ok", "switchyard", `running, healthy on ${dashboardUrl}`);
              else fail("switchyard", `running but /api/health returned ${res.status}`);
            } catch {
              fail("switchyard", `running but no answer on ${dashboardUrl}`);
            }
          }
        } else {
          fail("switchyard", `container is ${container.stdout.trim() || "unknown"} — docker logs ${CONTAINER_NAME}`);
        }
      } else {
        print("warn", "switchyard", "container not created — run `switchyard up`");
      }
    }
  }

  const cfgPath = configPath();
  if (existsSync(cfgPath)) print("ok", "config", cfgPath);
  else print("warn", "config", `${cfgPath} (use \`switchyard config set\` for client access; host setup uses \`switchyard up\`${process.platform === "linux" ? " with sudo" : ""})`);

  for (const agent of ["claude", "codex"] as const) {
    const version = await agentVersion(agent);
    const { name, pkg } = agents[agent];
    print(version ? "ok" : "warn", name, version ?? `not installed (npm install -g ${pkg})`);
  }

  console.log("");
  if (failures > 0) {
    console.log(pc.red(`${failures} check(s) failed.`));
    process.exitCode = 1;
  } else {
    console.log(pc.green("No failures."));
  }
}
