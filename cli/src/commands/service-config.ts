import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";

import {
  CONFIG_FILES, MAX_CONFIG_BYTES, dashboardConfig, diffConfig, parseConfigFile, serializeConfig,
  type ConfigFileName, type ConfigSettings,
} from "../../../dashboard/src/lib/config-as-code.js";
import { getServiceCronSchedule, ServiceCronConflict } from "../../../dashboard/src/lib/service-cron.js";
import { loadConfig } from "../core/config.js";
import { deployLogRedactor } from "../core/deploy-output.js";
import { UserError } from "../core/errors.js";
import { loadApplication, type Application } from "../core/link.js";
import type { ConfigFlags } from "./config.js";
import { connectDeployClient, type DeployClient } from "./deploy.js";

function exportFile(format = "toml"): ConfigFileName {
  const file = CONFIG_FILES.find(name => name === format || name === `switchyard.${format}`);
  if (!file) throw new UserError("Choose toml, json, switchyard.toml, switchyard.json, railway.toml or railway.json for --format.");
  return file;
}

/** Match dashboard precedence. Never skip a malformed preferred file. */
function readLocalConfig(path: string | undefined, directory: string) {
  for (const candidate of path === undefined ? CONFIG_FILES : [path]) {
    const file = CONFIG_FILES.find(name => candidate.endsWith(name)) ??
      (candidate.endsWith(".toml") ? "switchyard.toml" : candidate.endsWith(".json") ? "switchyard.json" : null);
    if (!file) throw new UserError("Choose a .toml or .json file for config diff.");
    let fd: number | undefined;
    try {
      fd = openSync(resolve(directory, candidate), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) throw new UserError("Choose a regular config file up to 64 KiB.");
      const bytes = Buffer.alloc(stat.size + 1);
      const count = readSync(fd, bytes);
      if (count !== stat.size) throw new UserError("Config file changed while reading. Try again.");
      const parsed = parseConfigFile(file, new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, count)));
      if (parsed.errors.length) throw new UserError(`Invalid service config. ${parsed.errors[0]}`);
      return parsed;
    } catch (error) {
      if (error instanceof UserError) throw error;
      if (path === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new UserError("Could not read the config. Choose a regular UTF-8 TOML or JSON file.");
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  throw new UserError(`No config found. Provide a path or create one of ${CONFIG_FILES.join(", ")}.`);
}

// JSON and TOML quote C0 controls. Escape C1 controls as well for terminal output.
const escaped = (value: string) => value.replace(/[\x7f-\x9f]/g, c => `\\u00${c.charCodeAt(0).toString(16)}`);

export async function serviceConfig(
  action: "export" | "diff",
  path: string | undefined,
  flags: ConfigFlags,
  options: { client?: Pick<DeployClient, "request">; directory?: string; log?: (text: string) => void } = {},
): Promise<void> {
  const log = options.log ?? console.log;
  const file = exportFile(flags.format);
  const local = action === "diff" ? readLocalConfig(path, options.directory ?? process.cwd()) : null;
  let client = options.client;
  if (!client) {
    const loaded = loadConfig();
    client = await connectDeployClient(loaded.config, loaded.path);
  }
  const app = await loadApplication<Application & ConfigSettings>(client, flags.service, options.directory);
  try {
    const schedules = await client.request<Parameters<typeof getServiceCronSchedule>[0]>(
      `schedule.list?id=${encodeURIComponent(app.applicationId)}&scheduleType=application`,
    );
    const settings = dashboardConfig({ ...app, cronSchedule: getServiceCronSchedule(schedules) });
    const live = parseConfigFile("switchyard.json", JSON.stringify(settings));
    if (live.errors.length) throw new UserError("The service has unsupported settings. Review its configuration in the dashboard.");
    const redact = deployLogRedactor(app);
    const sensitive = (value: string | number | string[] | undefined) =>
      !flags.showSecrets && (Array.isArray(value) ? value : [value]).some(item =>
        typeof item === "string" && redact(item) !== item);
    if (!local) {
      // A redacted value in a deployable file could silently replace a working command.
      if (diffConfig({}, live.config).some(({ after }) => sensitive(after))) {
        throw new UserError("The export may contain credentials. Review service commands or use --show-secrets in a secure terminal.");
      }
      log(escaped(serializeConfig(live.config, file)).trimEnd());
      return;
    }
    const changes = diffConfig(live.config, local.config);
    if (local.warnings.length) log(`Ignored ${local.warnings.length} unsupported config key(s).`);
    for (const { path, before, after } of changes) {
      if (sensitive(before) || sensitive(after)) log(`${path}  [change hidden]`);
      else log(escaped(`${path}  ${JSON.stringify(before) ?? "(unset)"} -> ${JSON.stringify(after)}`));
    }
    if (!changes.length) log("No changes to configured fields.");
  } catch (error) {
    if (error instanceof UserError) throw error;
    if (error instanceof ServiceCronConflict) throw new UserError(error.message);
    throw new UserError("Could not read service settings and schedules from Dokploy.");
  }
}
