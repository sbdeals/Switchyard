import { basename, resolve } from "node:path";
import { Command } from "commander";

import { configPath, dokployBaseUrl, loadConfig, type SwitchyardConfig } from "../core/config.js";
import { packDirectory } from "../core/deploy-pack.js";
import { createDeploymentLogStream, ensureDeployDomain, type DeployDomain } from "../core/deploy-output.js";
import { uploadPortEnvironment } from "../core/app-port-env.js";
import { connectDokployClient, DokployAuthError } from "../core/dokploy-api.js";
import { sessionPath } from "../core/dokploy-session.js";
import { UserError } from "../core/errors.js";
import { defaultEnvironment, linkedApplication, linkedEnvironment, readLink, type Application, type Project } from "../core/link.js";
import { sleep } from "../core/util.js";

export interface DeployFlags {
  service?: string;
  project?: string;
  detach?: boolean;
  includeEnv?: boolean;
  domain?: boolean;
}

export interface DeployClient {
  request<T>(path: string, init?: { method?: "GET" | "POST"; body?: unknown }): Promise<T>;
  upload(applicationId: string, archive: Uint8Array): Promise<void>;
}

interface Deployment {
  deploymentId: string;
  status: string;
  errorMessage?: string | null;
}

export function createDeployCommand(
  action: (path: string, flags: DeployFlags) => Promise<void> = deployCommand,
): Command {
  return new Command("deploy")
    .description("Deploy a directory to Dokploy (the Railway up equivalent)")
    .argument("[path]", "directory to deploy", ".")
    .option("--service <name>", "application name (default: linked service or directory name)")
    .option("--project <name>", "project to reuse or create (default: linked project or the only project)")
    .option("--detach", "return once the upload has queued a deployment")
    .option("--no-domain", "skip creating a generated domain when the application has none")
    .option("--include-env", "allow .env and .env.* files in the upload (ignore rules still apply)")
    .action(action);
}

export async function connectDeployClient(cfg: SwitchyardConfig, configPath?: string): Promise<DeployClient> {
  return connectDokployClient({
    base: dokployBaseUrl(cfg), email: cfg.adminEmail, password: cfg.adminPassword, configPath,
  });
}

export async function deployCommand(path: string, flags: DeployFlags): Promise<void> {
  const loaded = loadConfig();
  await deployDirectory(path, flags, await connectDeployClient(loaded.config, loaded.path), { hostIp: loaded.config.hostIp, configFilePath: loaded.path });
}

/** Kept separate from auth/argument parsing so the full API sequence is testable. */
export async function deployDirectory(
  path: string,
  flags: DeployFlags,
  client: DeployClient,
  options: { log?: (message: string) => void; pollIntervalMs?: number; timeoutMs?: number; directory?: string; hostIp?: string; configFilePath?: string } = {},
): Promise<void> {
  const log = options.log ?? console.log;
  let name = flags.service ?? basename(resolve(path));
  if (!name.trim() || (flags.project !== undefined && !flags.project.trim())) {
    throw new UserError("Service and project names must not be empty.");
  }
  const link = flags.project === undefined ? await readLink(options.directory) : undefined;
  const configFile = options.configFilePath ?? configPath();
  const packed = await packDirectory(path, { includeEnv: flags.includeEnv, excludeFiles: [configFile, sessionPath(configFile)] });
  if (packed.excludedEnvFiles.length > 0) {
    log(`Excluded env files: ${packed.excludedEnvFiles.join(", ")}. Use --include-env to opt in (ignore rules still apply).`);
  }
  const nixpacksFiles = ["package.json", "requirements.txt", "pyproject.toml", "Pipfile", "go.mod"];
  const buildType = packed.hasDockerfile ? "dockerfile" : "nixpacks";
  if (!packed.hasDockerfile && !nixpacksFiles.some((file) => packed.files.includes(file))) {
    throw new UserError("No Dockerfile or supported buildpack manifest in the packed directory. Add a root Dockerfile, or a Node.js, Python, or Go manifest for Nixpacks; check your ignore rules.");
  }
  log(`Packed ${packed.files.length} files (${packed.archive.length} bytes); build: ${buildType}.`);
  if (packed.skippedSymlinks.length > 0) {
    log(`Skipped ${packed.skippedSymlinks.length} symbolic link(s); include real files if the build needs them.`);
  }

  let projects = await client.request<Project[]>("project.all");
  const linked = link ? linkedEnvironment(projects, link) : undefined;
  const matches = linked ? [linked.project] : flags.project ? projects.filter((p) => p.name === flags.project) : projects;
  if (matches.length > 1) {
    throw new UserError(flags.project
      ? `More than one project is named ${flags.project}; rename duplicates in the dashboard.`
      : "More than one project exists. Select one with --project <name>.");
  }
  let project = matches[0];
  if (!project) {
    const projectName = flags.project ?? "Default";
    const created = await client.request<{ project: { projectId: string } }>("project.create", {
      method: "POST", body: { name: projectName },
    });
    // Dokploy creates a production environment with each project.
    projects = await client.request<Project[]>("project.all");
    project = projects.find((p) => p.projectId === created.project.projectId);
    if (!project) throw new UserError(`Created project ${projectName}, but Dokploy did not return its environment. Check the dashboard.`);
  }
  const environment = linked?.environment ?? defaultEnvironment(project);
  const linkedService = link && !flags.service ? linkedApplication(environment, link) : undefined;
  const applications = linkedService ? [linkedService] : (environment.applications ?? []).filter((a) => a.name === name);
  if (applications.length > 1) {
    throw new UserError(`More than one application is named ${name} in ${project.name}/${environment.name}; rename duplicates in the dashboard.`);
  }
  const application = applications[0] ?? await client.request<Application>("application.create", {
    method: "POST", body: { name, appName: name, environmentId: environment.environmentId, sourceType: "drop" },
  });
  name = application.name;
  const { applicationId } = application;
  const deploymentPath = `deployment.all?applicationId=${encodeURIComponent(applicationId)}`;
  const previous = await client.request<Deployment[]>(deploymentPath);
  if (previous.some((d) => d.status === "running")) {
    throw new UserError(`${name} already has a running deployment. Wait for it to finish before uploading another directory.`);
  }
  const previousIds = new Set(previous.map((d) => d.deploymentId));
  log(`Deploying ${project.name}/${environment.name}/${name} (${applicationId}).`);
  let current: Application & { appName?: string };
  let env: string;
  try {
    current = await client.request<Application>(`application.one?applicationId=${encodeURIComponent(applicationId)}`);
    env = uploadPortEnvironment(current);
    await client.request("application.update", {
      method: "POST",
      body: {
        applicationId,
        buildType,
        ...(packed.hasDockerfile ? { dockerfile: "Dockerfile", dockerContextPath: ".", dockerBuildStage: null } : {}),
        // Updating only env leaves build secrets and unrelated settings intact.
        ...(env !== (current.env ?? "") ? { env } : {}),
      },
    });
  } catch (error) {
    if (error instanceof DokployAuthError) throw error;
    // Both responses can contain environment values. Do not echo their bodies.
    throw new UserError("Could not prepare application variables and build settings. Check the dashboard before retrying the upload.");
  }
  let generatedDomain: DeployDomain | undefined;
  if (flags.domain !== false && !current.domains?.length) {
    try {
      generatedDomain = await ensureDeployDomain(client, current, env, options.hostIp);
      if (!generatedDomain) log("Could not generate a public domain. Add one in the dashboard, or configure hostIp and deploy again.");
    } catch (error) {
      if (error instanceof DokployAuthError) throw error;
      // Domain errors can include response bodies. Avoid echoing credentials or variables.
      log("Could not create a generated domain. Check the application's domains in the dashboard before retrying.");
    }
  }
  // v0.30.10 dropDeployment switches the source to drop AND queues the deploy.
  await client.upload(applicationId, packed.archive);
  log("Upload accepted; deployment queued.");

  if (!flags.detach) {
    const deadline = Date.now() + (options.timeoutMs ?? 15 * 60_000);
    let trackedId: string | undefined;
    let lastStatus: string | undefined;
    let logWarning = false;
    const stream = createDeploymentLogStream(log);
    for (;;) {
      const deployments = await client.request<Deployment[]>(deploymentPath);
      const fresh = deployments.filter((d) => !previousIds.has(d.deploymentId));
      if (!trackedId && fresh.length > 1) {
        throw new UserError(`Multiple deployments appeared for ${name}; check the dashboard to identify this upload.`);
      }
      trackedId ??= fresh[0]?.deploymentId;
      const deployment = fresh.find((d) => d.deploymentId === trackedId);
      if (deployment && deployment.status !== lastStatus) {
        log(`Deployment ${deployment.deploymentId}: ${deployment.status}`);
        lastStatus = deployment.status;
      }
      if (deployment) {
        try {
          // Dokploy checks deployment access and resolves its stored logPath/server.
          // Never read old deployments or the application's current container logs.
          const buildLog = await client.request<string>(`deployment.readLogs?deploymentId=${encodeURIComponent(deployment.deploymentId)}&tail=10000`);
          if (typeof buildLog === "string") stream.append(buildLog);
        } catch (error) {
          if (error instanceof DokployAuthError) throw error;
          if (!logWarning) log("Build logs are temporarily unavailable; continuing to wait for the deployment.");
          logWarning = true;
        }
      }
      if (deployment?.status === "done") { stream.flush(); break; }
      if (deployment?.status === "error" || deployment?.status === "cancelled") {
        stream.flush();
        throw new UserError(`Deployment ${deployment.deploymentId} failed (${deployment.status})${deployment.errorMessage ? `: ${deployment.errorMessage}` : ". Check its build logs in the dashboard."}`);
      }
      if (Date.now() >= deadline) {
        stream.flush();
        throw new UserError(`Timed out waiting for deployment${trackedId ? ` ${trackedId}` : " to start"}. It may still be running; check the dashboard. Use --detach to return after upload.`);
      }
      await sleep(options.pollIntervalMs ?? 2000);
    }
  }
  const detail = await client.request<Application>(`application.one?applicationId=${encodeURIComponent(applicationId)}`);
  const domains = detail.domains?.length ? detail.domains : generatedDomain ? [generatedDomain] : [];
  for (const domain of domains) {
    log(`URL: ${domain.https ? "https" : "http"}://${domain.host}${domain.path ?? ""}`);
  }
  if (!domains.length) log("No domain configured. Add one in the dashboard to expose this application.");
}
