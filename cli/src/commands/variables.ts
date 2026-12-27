import { Command } from "commander";

import { loadConfig } from "../core/config.js";
import { applicationEnv, environmentPayload } from "../core/dokploy-api.js";
import { UserError } from "../core/errors.js";
import { dotenvAssignments } from "../core/dotenv.js";
import { removeManagedAppPortMarker } from "../core/app-port-env.js";
import { DokployAuthError } from "../core/dokploy-api.js";
import { resolveApplication, type Application } from "../core/link.js";
import { connectDeployClient, type DeployClient } from "./deploy.js";

export interface VariablesFlags {
  service?: string;
  reveal?: boolean;
  deploy?: boolean;
}

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function createVariablesCommand(
  action: (action: string, values: string[], flags: VariablesFlags) => Promise<void> = variablesCommand,
): Command {
  return new Command("variables")
    .description("List or edit an application's environment variables")
    .argument("[action]", "list, set, or unset", "list")
    .argument("[values...]", "KEY=VALUE pairs for set, or keys for unset")
    .option("--service <name>", "application name or ID (default: linked service)")
    .option("--reveal", "show variable values when listing")
    .option("--deploy", "redeploy after saving variables")
    .action(action);
}

export async function variablesCommand(action: string, values: string[], flags: VariablesFlags): Promise<void> {
  const { config, path } = loadConfig();
  await variables(action, values, flags, await connectDeployClient(config, path));
}

function encodeValue(value: string): string {
  if (value.includes("\0")) throw new UserError("Variable values must not contain a NUL character.");
  if (value === "" || (!/[#\r\n]/.test(value) && value.trim() === value && !/^["'`]/.test(value))) return value;
  // A backslash before the closing quote can absorb following dotenv assignments.
  if (value.endsWith("\\")) throw new UserError("A variable value requiring quotes must not end in a backslash; dotenv can interpret it as an escaped closing quote.");
  // Single quotes and backticks preserve backslashes literally in dotenv.
  for (const quote of ["'", "`", '"']) {
    if (!value.includes(quote) && !(quote === '"' && /\\[nr]/.test(value))) return quote + value + quote;
  }
  throw new UserError("A variable value cannot be safely quoted as dotenv. Remove one kind of quote character from that value.");
}

export async function variables(
  action: string,
  values: string[],
  flags: VariablesFlags,
  client: Pick<DeployClient, "request">,
  options: { log?: (message: string) => void; directory?: string } = {},
): Promise<void> {
  const log = options.log ?? console.log;
  if (!["list", "set", "unset"].includes(action)) throw new UserError("Variables action must be list, set, or unset.");
  if (action === "list" && (values.length > 0 || flags.deploy)) throw new UserError("variables list accepts no values or --deploy flag.");
  if (action !== "list" && (values.length === 0 || flags.reveal)) throw new UserError("variables set/unset needs at least one value/key and does not accept --reveal.");
  const updates = new Map<string, string>();
  for (const value of values) {
    const equals = value.indexOf("=");
    const key = action === "set" ? value.slice(0, equals < 0 ? value.length : equals) : value;
    if (!KEY.test(key) || (action === "set" && equals < 0)) {
      throw new UserError("Use KEY=VALUE for set or KEY for unset; keys must contain only letters, digits, and underscores and must not start with a digit.");
    }
    updates.set(key, action === "set" ? encodeValue(value.slice(equals + 1)) : "");
  }

  const safeClient: Pick<DeployClient, "request"> = {
    async request<T>(path: string): Promise<T> {
      try {
        return await client.request<T>(path);
      } catch (error) {
        if (error instanceof DokployAuthError) throw error;
        throw new UserError("Could not resolve the service from Dokploy. Check the platform and try again.");
      }
    },
  };
  const { applicationId } = await resolveApplication(safeClient, flags.service, options.directory);
  let application: Application;
  let env: string;
  try {
    application = await client.request<Application>(`application.one?applicationId=${encodeURIComponent(applicationId)}`);
    env = applicationEnv(application);
  } catch (error) {
    if (error instanceof DokployAuthError || (error instanceof UserError && /did not return/.test(error.message))) throw error;
    // API errors can contain the response body, including environment values.
    throw new UserError("Could not read variables from Dokploy. Check the platform and try again.");
  }
  if (action !== "list" && updates.has("PORT")) env = removeManagedAppPortMarker(env);
  const entries = dotenvAssignments(env);
  if (action === "list") {
    const listed = new Map(entries.map((entry) => [entry.key, env.slice(entry.valueStart, entry.valueEnd)]));
    for (const [key, value] of listed) log(`${key}=${flags.reveal ? value : "********"}`);
    if (listed.size === 0) log("No variables configured.");
    return;
  }

  const present = new Set(entries.map((entry) => entry.key));
  // Dokploy fills in shared variables and the app's own. Any other name would
  // make the next deployment fail.
  const known = (name: string) => present.has(name) || updates.has(name)
    || /^(project|environment|vault)\..*\S$|^DOKPLOY_DEPLOY_URL$/.test(name);
  for (const [key, value] of updates) {
    const link = [...value.matchAll(/\$\{\{(.*?)\}\}/g)].find(([, name]) => !known(name!));
    if (!link) continue;
    const name = link[1]!.trim();
    throw new UserError(known(name) ? `Write ${link[0]} without spaces: \${{${name}}}. Nothing was saved.`
      : name.includes(".") ? `${link[0]} is a link to another service. Only the dashboard can fill it in, so nothing was saved. Set ${key} in the app's Variables tab instead.`
      : `The app has no variable for ${link[0]}, so nothing was saved. Check the name.`);
  }
  for (const { key, valueStart, valueEnd } of action === "unset" ? entries : []) {
    const link = [...env.slice(valueStart, valueEnd).matchAll(/\$\{\{(.*?)\}\}/g)].find(([, name]) => updates.has(name!) && present.has(name!));
    if (link && !updates.has(key)) throw new UserError(`${key} uses ${link[0]}, so nothing was saved. Change ${key} first, or unset both.`);
  }
  // Work backwards so replacing a multiline value cannot invalidate offsets.
  for (const entry of entries.reverse()) {
    if (!updates.has(entry.key)) continue;
    env = action === "set"
      ? env.slice(0, entry.valueStart) + updates.get(entry.key)! + env.slice(entry.valueEnd)
      : env.slice(0, entry.start) + entry.comment + env.slice(entry.end);
  }
  if (action === "set") {
    const newline = env.match(/\r\n|\r|\n/)?.[0] ?? "\n";
    for (const [key, value] of updates) {
      if (present.has(key)) continue;
      if (env && !/[\r\n]$/.test(env)) env += newline;
      env += `${key}=${value}${newline}`;
    }
  }
  try {
    await client.request("application.saveEnvironment", { method: "POST", body: environmentPayload(applicationId, application, env) });
  } catch (error) {
    if (error instanceof DokployAuthError) throw error;
    throw new UserError("Could not save variables to Dokploy. Check the platform and try again.");
  }
  if (flags.deploy) {
    try {
      await client.request("application.deploy", { method: "POST", body: { applicationId } });
    } catch (error) {
      if (error instanceof DokployAuthError) {
        throw new UserError(`Variables saved, but deployment could not be queued: ${error.message}`);
      }
      throw new UserError("Variables saved, but deployment could not be queued; redeploy to apply.");
    }
    log("Variables saved; deployment queued.");
  } else {
    log("Variables saved; redeploy to apply.");
  }
}
