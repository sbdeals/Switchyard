import { basename, resolve } from "node:path";
import { Command, Option } from "commander";

import { configPath, dokployBaseUrl, loadConfig, type SwitchyardConfig } from "../core/config.js";
import { packDirectory } from "../core/deploy-pack.js";
import { attachLocalDomain, createDeploymentLogStream, deployLogRedactor, ensureDeployDomain, publicDomainUrl, type DeployDomain } from "../core/deploy-output.js";
import { managedAppPort, uploadPortEnvironment } from "../core/app-port-env.js";
import { applicationEnv, connectDokployClient, DokployAuthError, DokployHttpError, environmentPayload } from "../core/dokploy-api.js";
import { sessionPath } from "../core/dokploy-session.js";
import { UserError } from "../core/errors.js";
import { defaultEnvironment, linkedApplication, linkedEnvironment, readLink, type Application, type Project } from "../core/link.js";
import { deployRouting, localRoot, localRouterResponds, readyLocalUrl, type DeployRouting } from "../core/local-links.js";
import { sleep } from "../core/util.js";

export interface DeployFlags {
  service?: string;
  project?: string;
  detach?: boolean;
  includeEnv?: boolean;
  domain?: boolean;
  builder?: string;
}

const BUILDERS = ["nixpacks", "dockerfile", "railpack", "static", "heroku_buildpacks", "paketo_buildpacks"] as const;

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
    .option("--domain", "add a local HTTP route or a public server domain, including for an existing application")
    .option("--no-domain", "skip route creation and keep existing domains")
    .option("--include-env", "allow .env and .env.* files in the upload (ignore rules still apply)")
    .addOption(new Option("--builder <builder>", "choose a builder (default: preserve the app's builder, otherwise detect Dockerfile)").choices(BUILDERS))
    .action(action);
}

export async function connectDeployClient(cfg: SwitchyardConfig, configPath?: string): Promise<DeployClient> {
  return connectDokployClient({
    base: dokployBaseUrl(cfg), email: cfg.adminEmail, password: cfg.adminPassword, configPath,
  });
}

export async function deployCommand(path: string, flags: DeployFlags): Promise<void> {
  const { config, path: configFilePath } = loadConfig();
  const routing = deployRouting(config);
  if (flags.domain && routing.localOnly && (!routing.localPort || !await localRouterResponds(routing.localPort))) {
    throw new UserError("Local routing is unavailable. No files uploaded. Run `switchyard local-ingress up` and retry. " +
      "If Dokploy has not created its routing configuration yet, deploy once with --no-domain first.");
  }
  await deployDirectory(path, flags, await connectDeployClient(config, configFilePath), {
    hostIp: config.hostIp, ...routing, configFilePath,
  });
}

/** Kept separate from auth/argument parsing so the full API sequence is testable. */
export async function deployDirectory(
  path: string,
  flags: DeployFlags,
  client: DeployClient,
  options: DeployRouting & { log?: (message: string) => void; pollIntervalMs?: number; timeoutMs?: number; directory?: string; hostIp?: string; configFilePath?: string } = {},
): Promise<void> {
  const log = options.log ?? console.log;
  let name = flags.service ?? basename(resolve(path));
  if (!name.trim() || (flags.project !== undefined && !flags.project.trim())) {
    throw new UserError("Service and project names must not be empty.");
  }
  if (flags.builder !== undefined && !BUILDERS.some((builder) => builder === flags.builder)) {
    throw new UserError(`Unknown builder. Choose one of: ${BUILDERS.join(", ")}.`);
  }
  const link = flags.project === undefined ? await readLink(options.directory) : undefined;
  const configFile = options.configFilePath ?? configPath();
  const packed = await packDirectory(path, { includeEnv: flags.includeEnv, excludeFiles: [configFile, sessionPath(configFile)] });
  if (packed.excludedEnvFiles.length > 0) {
    log(`Excluded env files: ${packed.excludedEnvFiles.join(", ")}. Use --include-env to opt in (ignore rules still apply).`);
  }
  const nixpacksFiles = ["package.json", "requirements.txt", "pyproject.toml", "Pipfile", "go.mod"];
  if (flags.builder === undefined && !packed.hasDockerfile && !nixpacksFiles.some((file) => packed.files.includes(file))) {
    throw new UserError("No Dockerfile or supported buildpack manifest in the packed directory. Add a root Dockerfile, or a Node.js, Python, or Go manifest for Nixpacks; check your ignore rules. For a plain website, add --builder static to every deploy.");
  }
  log(`Packed ${packed.files.length} files (${packed.archive.length} bytes).`);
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
  const detailPath = `application.one?applicationId=${encodeURIComponent(applicationId)}`;
  async function readBuildSettings() {
    try {
      return await client.request<Application & { applicationStatus?: string }>(detailPath);
    } catch (error) {
      if (error instanceof DokployAuthError) throw error;
      // The response can contain environment values. Do not echo its body.
      throw new UserError("Could not prepare application variables and build settings. Check the dashboard before retrying the upload.");
    }
  }
  // Project summaries may be stale or omit build settings. Read the current
  // application before deciding, so deploy never resets a Build-tab choice.
  const existing = applications[0] ? await readBuildSettings() : undefined;
  const preserved = flags.builder === undefined && !!existing?.buildType;
  const buildType = flags.builder ?? (existing?.buildType || (packed.hasDockerfile ? "dockerfile" : "nixpacks"));
  const origin = flags.builder ? "chosen" : preserved ? "preserved" : packed.hasDockerfile ? "auto-detected" : "auto";
  log(`Builder: ${buildType} (${origin}).`);
  if (preserved && packed.hasDockerfile && buildType !== "dockerfile") {
    log(`Found a Dockerfile, but this app builds with ${buildType}. To use the Dockerfile, run this again with --builder dockerfile.`);
  }
  // Only the packed root Dockerfile's final stage was read, so ignore its port
  // when this app builds from another file or stops at another stage.
  const rootDockerfile = packed.hasDockerfile && buildType === "dockerfile" && (existing?.buildType !== "dockerfile" ||
    ((existing.dockerfile || "Dockerfile").replace(/^(?:\.?\/)+/, "") === "Dockerfile" && !existing.dockerBuildStage));
  // Dokploy serves a static build with nginx on port 80, whatever PORT says.
  const imagePort = buildType === "static" ? 80 : rootDockerfile ? packed.dockerfilePort : undefined;
  const deploymentPath = `deployment.all?applicationId=${encodeURIComponent(applicationId)}`;
  const previous = await client.request<Deployment[]>(deploymentPath);
  const active = previous.find((d) => d.status === "running" || d.status === "queued");
  if (active) {
    throw new UserError(`${name} already has a ${active.status} deployment. Wait for it to finish before uploading another directory.`);
  }
  const previousIds = new Set(previous.map((d) => d.deploymentId));
  log(`Deploying ${project.name}/${environment.name}/${name} (${applicationId}).`);
  const current = await readBuildSettings();
  if (options.localOnly && flags.domain && current.serverId !== null) {
    throw new UserError("Cannot confirm this application runs locally. Use --no-domain and configure its server domain in the dashboard.");
  }
  // Only a new app on a loopback proxy gets an automatic local address.
  // Explicit --domain can add a local route alongside an old public domain.
  const autoDomain = applications.length === 0 && !current.domains?.length &&
    (options.localOnly ? !!options.localPort && !options.exposed : options.autoDomain !== false);
  const createDomain = (flags.domain ?? autoDomain) && (options.localOnly
    ? current.serverId === null && !current.domains?.some(localRoot)
    : !current.domains?.length);
  let env: string;
  try {
    const before = applicationEnv(current);
    // Other apps may already call an app without an address on its current port.
    // A stopped app is idle again, and somebody can delete an app's deployments.
    const deployed = previous.length > 0 || (current.applicationStatus ?? "idle") !== "idle";
    env = uploadPortEnvironment({ env: before, domains: current.domains }, imagePort, deployed && !createDomain);
    if (env !== before) {
      try {
        await client.request("application.saveEnvironment", {
          method: "POST", body: environmentPayload(applicationId, current, env),
        });
      } catch (error) {
        // Dokploy returns 403, or 401 even after a renewed sign-in, for a missing
        // envVars:write role permission. For 401, confirm this session can still
        // read the application before continuing the upload with the existing env.
        const forbidden = error instanceof DokployHttpError && error.status === 403;
        // The session-caching client renews once on 401; a 401 on the renewed
        // session surfaces as DokployAuthError and stops the deploy (known limit).
        const rejected = error instanceof DokployHttpError && error.status === 401;
        if (!forbidden && !rejected) throw error;
        if (rejected) await client.request(detailPath);
        log("Dokploy denied permission to update PORT. Uploading with the application's existing environment.");
        env = before;
      }
    }
    if (!preserved) await client.request("application.update", {
      method: "POST",
      body: {
        applicationId,
        buildType,
        ...(buildType === "dockerfile" && existing?.buildType !== "dockerfile"
          ? { dockerfile: "Dockerfile", dockerContextPath: ".", dockerBuildStage: null }
          : {}),
      },
    });
  } catch (error) {
    if (error instanceof DokployAuthError) throw error;
    // Both responses can contain environment values. Do not echo their bodies.
    throw new UserError("Could not prepare application variables and build settings. Check the dashboard before retrying the upload.");
  }
  const publicNote = `This address is public: anyone who can reach your server can open it. To remove it, use the Networking tab in the dashboard.${
    applications.length === 0 ? " With --no-domain, a new app gets no address." : ""}`;
  let saidPublic = false;
  // Like the dashboard, give a new app its URL first. Later runs create none, so
  // it would have no URL for good if its first deployment failed.
  if (createDomain && !options.localOnly && applications.length === 0) {
    try {
      const created = await ensureDeployDomain(client, current, env, options.hostIp, imagePort);
      const url = created && publicDomainUrl(created);
      // Say it now: the build goes on if somebody stops this command.
      if (url) {
        log(`URL: ${url}`);
        log(publicNote);
        saidPublic = true;
      }
    } catch {
      // Tried once more after the deployment, which reports the problem.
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
    let nextLogRead = 0;
    let transientDelay = 0;
    const redact = deployLogRedactor(current);
    const stream = createDeploymentLogStream((line) => log(redact(line)));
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
      const terminal = deployment && ["done", "error", "cancelled"].includes(deployment.status);
      if (deployment && (Date.now() >= nextLogRead || (terminal && transientDelay > 0))) {
        try {
          // Dokploy checks deployment access and resolves its stored logPath/server.
          // Never read old deployments or the application's current container logs.
          const buildLog = await client.request<string>(`deployment.readLogs?deploymentId=${encodeURIComponent(deployment.deploymentId)}&tail=10000`);
          if (typeof buildLog === "string") stream.append(buildLog);
          transientDelay = 0;
        } catch (error) {
          if (error instanceof DokployAuthError && (error.reason === "session" || error.reason === "invalid")) throw error;
          let warning = "Build logs are temporarily unavailable; continuing to wait for the deployment.";
          if (error instanceof DokployHttpError && [403, 405, 410, 501].includes(error.status)) {
            nextLogRead = Infinity;
            transientDelay = 0;
            warning = `Build logs are unavailable (HTTP ${error.status}). Continuing to wait for the deployment.`;
          } else if (error instanceof DokployAuthError && error.reason === "rate-limit") {
            nextLogRead = Date.now() + (error.retryAfterSeconds ?? 60) * 1000;
            transientDelay = 0;
            warning = error.message;
          } else {
            // A 404 can mean the file isn't created yet. Back off, but make
            // one last attempt at completion for a short build.
            transientDelay = Math.min(60_000, transientDelay ? transientDelay * 2 : 2000);
            nextLogRead = Date.now() + transientDelay;
          }
          if (!logWarning) log(warning);
          logWarning = true;
        }
      }
      if (deployment?.status === "done") { stream.flush(); break; }
      if (deployment?.status === "error" || deployment?.status === "cancelled") {
        stream.flush();
        throw new UserError(`Deployment ${deployment.deploymentId} failed (${deployment.status})${deployment.errorMessage ? `: ${redact(deployment.errorMessage)}` : ". Check its build logs in the dashboard."}`);
      }
      if (Date.now() >= deadline) {
        stream.flush();
        throw new UserError(`Timed out waiting for deployment${trackedId ? ` ${trackedId}` : " to start"}. It may still be running; check the dashboard. Use --detach to return after upload.`);
      }
      await sleep(options.pollIntervalMs ?? 2000);
    }
  }
  let domains: DeployDomain[];
  let localApp = false;
  try {
    const detail = await client.request<Application>(detailPath);
    domains = detail.domains ?? [];
    localApp = current.serverId === null && detail.serverId === null;
    if (options.localOnly && localApp && options.localPort && createDomain && !domains.some(localRoot)) {
      if (!await localRouterResponds(options.localPort)) {
        log("Local routing is unavailable. Run `switchyard local-ingress up` and deploy with --domain.");
        return;
      }
      if (options.exposed) log("This proxy is exposed. Anyone who can reach it can request the app.");
      domains = [...domains, await attachLocalDomain(client, application, env, imagePort)];
    } else if (!options.localOnly && createDomain && !domains.length) {
      const generated = await ensureDeployDomain(client, detail, env, options.hostIp, imagePort);
      if (generated) domains = [generated];
    }
  } catch (error) {
    if (error instanceof DokployAuthError) log(error.message);
    log("Could not verify the application's domain. Check its domains in the dashboard.");
    return;
  }
  if (options.localOnly) {
    const root = domains.find(localRoot);
    if (!localApp) {
      log("Local placement could not be confirmed. Check the app's server and domains in the dashboard.");
      return;
    } else if (!options.localPort) {
      log("Local routing is off. To add a link, run `switchyard local-ingress up` and deploy with --domain.");
      return;
    } else if (!root) {
      log("No local HTTP route. Deploy with --domain to add a local link.");
      return;
    }
    if (flags.detach) {
      log(`Route queued for ${root.host} on HTTP port ${options.localPort}. Check the dashboard after deployment.`);
    } else {
      const url = await readyLocalUrl(root, options.localPort);
      if (url) log(`URL: ${url}`);
      else log("The local app did not return a successful HTTP response. Check local ingress, the app port and its logs.");
    }
  } else {
    for (const domain of domains) {
      const url = publicDomainUrl(domain);
      if (url) log(`URL: ${url}`);
      else log("Could not display a configured domain. Check its hostname in the dashboard.");
    }
    if (!domains.length) {
      log("No domain configured. Add one in the dashboard or use --domain to expose this application.");
      return;
    }
    if (createDomain && !saidPublic) log(publicNote);
  }
  const worked = previous.some((d) => d.status === "done");
  // An image can ignore PORT and use its own. Port 3000 is Switchyard's default.
  const port = managedAppPort(env);
  if (port && imagePort && imagePort !== port) {
    log(`${buildType === "static" ? "A static site uses" : "The Dockerfile names"} port ${imagePort}, but the address uses port ${port}. If the address doesn't open, change its port to ${imagePort} (Networking tab in the dashboard).`);
  } else if (rootDockerfile && !imagePort && port === 3000 && (!worked || existing?.buildType !== "dockerfile")) {
    log("No port was found in the Dockerfile, so port 3000 is a guess. If the address doesn't open, change its port to the one your app listens on (Networking tab in the dashboard).");
  }
}
