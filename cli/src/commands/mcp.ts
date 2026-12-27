import { isUtf8 } from "node:buffer";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { dokployBaseUrl, isLocalDokployEndpoint, loadConfig, writePrivateFile } from "../core/config.js";
import { UserError } from "../core/errors.js";
import { mergeCodexConfig, mergeJsonConfig } from "../core/mcp-config.js";
import { agentVersion } from "./agent.js";

interface McpFlags {
  client?: string;
  dryRun?: boolean;
  print?: boolean;
}

/** The standalone entry reads these variables at import time. Always pair the
 * saved credentials with their own validated endpoint, never an inherited URL. */
async function serve(): Promise<void> {
  const { config } = loadConfig();
  process.env.DOKPLOY_URL = dokployBaseUrl(config);
  process.env.DOKPLOY_ORIGIN = new URL(process.env.DOKPLOY_URL).origin;
  if ([config.adminEmail, config.adminPassword].some((value) =>
    typeof value !== "string" || value.includes("\0"))) {
    throw new UserError("Invalid Dokploy credentials in the Switchyard config.");
  }
  process.env.DOKPLOY_EMAIL = config.adminEmail;
  process.env.DOKPLOY_PASSWORD = config.adminPassword;
  if (!isLocalDokployEndpoint(config)) process.env.SWITCHYARD_MCP_DISABLE_DOCKER = "1";
  if (process.platform === "win32") process.env.DOCKER_SOCKET ??= "//./pipe/docker_engine";
  if (!config.adminEmail || !config.adminPassword) {
    console.error("Set adminEmail and adminPassword in your Switchyard user config before calling Dokploy tools.");
  }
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
  const { client } = flags;
  const preview = flags.print || flags.dryRun;
  if (action === "serve" && !client && !preview) return serve();
  if (action !== undefined || (client !== "codex" && client !== "claude" && client !== "cursor")) {
    throw new UserError("Use `switchyard mcp --client <codex|claude|cursor> [--dry-run]` or `switchyard mcp serve`.");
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
