import { isUtf8 } from "node:buffer";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { credentialOrigin, type DashboardRoute } from "../core/cluster-api.js";
import { dashboardCall } from "../core/cluster-views.js";
import { dokployBaseUrl, isLocalDokployEndpoint, loadConfig, writePrivateFile } from "../core/config.js";
import { UserError } from "../core/errors.js";
import { mergeCodexConfig, mergeJsonConfig } from "../core/mcp-config.js";
import { grantsPath, issueGrant, listGrants, revokeGrant, type GrantFlags } from "../core/mcp-grants.js";
import { agentVersion } from "./agent.js";

interface McpFlags extends GrantFlags {
  client?: string;
  dryRun?: boolean;
  print?: boolean;
  id?: string;
  port?: number;
  url?: string;
  readOnly?: boolean;
}

function ownerConfig(required: boolean) {
  const { config } = loadConfig();
  if ([config.adminEmail, config.adminPassword].some((value) =>
    typeof value !== "string" || value.includes("\0"))) {
    throw new UserError("Invalid Dokploy credentials in the Switchyard config.");
  }
  if (!config.adminEmail.trim() || !config.adminPassword) {
    const message = "Set adminEmail and adminPassword in your Switchyard user config before calling Dokploy tools.";
    if (required) throw new UserError(message);
    console.error(message);
  }
  return config;
}

/** Both owner entries read these variables at import time. Always pair the
 * saved credentials with their own validated endpoint, never an inherited URL. */
async function serve({ port, readOnly }: Pick<McpFlags, "port" | "readOnly">): Promise<void> {
  const config = ownerConfig(port !== undefined || !!readOnly);
  process.env.DOKPLOY_URL = dokployBaseUrl(config);
  process.env.DOKPLOY_ORIGIN = new URL(process.env.DOKPLOY_URL).origin;
  process.env.DOKPLOY_EMAIL = config.adminEmail;
  process.env.DOKPLOY_PASSWORD = config.adminPassword;
  if (port !== undefined || readOnly || !isLocalDokployEndpoint(config)) process.env.SWITCHYARD_MCP_DISABLE_DOCKER = "1";
  if (port !== undefined) {
    process.env.SWITCHYARD_MCP_GRANTS_FILE = grantsPath();
    process.env.SWITCHYARD_MCP_PORT = String(port);
    await import(new URL("./mcp-gateway.cjs", import.meta.url).href);
    return;
  }
  if (readOnly) process.env.SWITCHYARD_MCP_READ_ONLY = "1";
  if (process.platform === "win32") process.env.DOCKER_SOCKET ??= "//./pipe/docker_engine";
  await import(new URL("./mcp-server.cjs", import.meta.url).href);
}

function readSettings(path: string): string {
  try {
    if (!lstatSync(path).isFile()) throw new UserError("MCP config must be a regular file. No file changed.");
    const data = readFileSync(path);
    if (!isUtf8(data)) throw new UserError("MCP config must be UTF-8. No file changed.");
    return data.toString("utf8");
  } catch (err) {
    if (err instanceof UserError) throw err;
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw new UserError("Cannot read the MCP config. Check its permissions.");
  }
}

export async function mcpCommand(action: string | undefined, flags: McpFlags): Promise<void> {
  // Never fall back to owner access for a delegated command or ignore a
  // misplaced scope or preview flag.
  const only = (...keys: (keyof McpFlags)[]) => Object.keys(flags).every((key) => keys.includes(key as keyof McpFlags));
  if ((action === "team" || action === "admin") && only("url")) {
    if (!flags.url) throw new UserError("Specify a trusted dashboard origin with --url.");
    const origin = credentialOrigin(flags.url);
    const delegated = action === "team";
    const call = (route: DashboardRoute, body?: { action: string; [key: string]: unknown }, signal?: AbortSignal) => {
      if (body?.action === "invite" || body?.key !== undefined) throw new UserError("Use the dashboard to manage secrets.");
      return dashboardCall(origin, delegated, route, body, signal);
    };
    try {
      const { default: cluster } = await import(new URL("./mcp-cluster.cjs", import.meta.url).href);
      return await cluster.serveCluster(delegated, call);
    } catch (error) {
      if (error instanceof UserError) throw error;
      throw new UserError("Could not start the dashboard MCP server. Check your access and dashboard URL.");
    }
  }
  if (action === "connect" && only("url")) {
    process.env.SWITCHYARD_MCP_URL = flags.url ?? "http://127.0.0.1:3741/mcp";
    await import(new URL("./mcp-connect.cjs", import.meta.url).href);
    return;
  }
  if (action === "gateway" && only("port")) return serve({ port: flags.port ?? 3741 });
  if (action === "serve" && only("readOnly")) return serve({ readOnly: flags.readOnly });
  if (action === "grant" && only("name", "project", "environment", "role", "ttlHours")) {
    console.log(JSON.stringify(await issueGrant(ownerConfig(true), flags)));
    return;
  }
  if (action === "grants" && only()) {
    console.log(JSON.stringify(listGrants(), null, 2));
    return;
  }
  if (action === "revoke" && only("id")) {
    await revokeGrant(flags.id);
    console.log("MCP grant revoked.");
    return;
  }
  const { client } = flags;
  const preview = flags.print || flags.dryRun;
  if (action !== undefined || !only("client", "print", "dryRun") ||
      (client !== "codex" && client !== "claude" && client !== "cursor")) {
    throw new UserError("Use `switchyard mcp --client <codex|claude|cursor> [--dry-run]` for owner setup or see `switchyard mcp --help` for scoped access.");
  }

  const paths = {
    codex: join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml"),
    claude: ".mcp.json",
    cursor: join(homedir(), ".cursor", "mcp.json"),
  };
  if (client === "codex") {
    const version = await agentVersion("codex");
    console.log(version ? `OpenAI Codex ${version}` : "OpenAI Codex CLI not found. Install it with npm install -g @openai/codex");
  }

  const path = paths[client];
  const merge = client === "codex" ? mergeCodexConfig : mergeJsonConfig;
  const current = readSettings(path);
  let next: string;
  try {
    next = merge(current);
  } catch (error) {
    if (error instanceof UserError) throw error;
    throw new UserError("Cannot safely parse the MCP config. No file changed.");
  }
  if (preview) {
    // Never print a merged file. Even the server's own env table may contain secrets.
    console.log(`Preview for ${path} (no changes)\n${merge("")}`);
  } else {
    if (next !== current) {
      try {
        writePrivateFile(path, next);
      } catch {
        throw new UserError(`Cannot write the MCP config at ${path}. Check the directory permissions.`);
      }
    }
    console.log(`${next === current ? "Already configured in" : "Updated"} ${path}`);
  }
  if (client === "codex") {
    console.log("Alternative for a new entry\ncodex mcp add switchyard -- switchyard mcp serve");
  }
  console.log("Keep switchyard on the agent's PATH, then restart the agent. Only connect trusted agents. They can read secrets and manage services.");
}
