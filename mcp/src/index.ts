#!/usr/bin/env node
/**
 * Switchyard MCP server — stdio entrypoint.
 *
 * Launched by Codex, Claude Code or Cursor. Talks to Dokploy with
 * its own admin credentials from env (DOKPLOY_URL, DOKPLOY_EMAIL,
 * DOKPLOY_PASSWORD; optional DOKPLOY_ORIGIN, DOCKER_SOCKET). Communicates over
 * stdio only — nothing is bound to a network port.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { createInspectionServer, createServer } from "./server.js";

async function main(): Promise<void> {
  const server = process.env.SWITCHYARD_MCP_READ_ONLY === "1"
    ? createInspectionServer({ role: "viewer" }) : createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Keep stdout clean for the protocol; log to stderr.
  process.stderr.write("[switchyard-mcp] ready (stdio)\n");
}

main().catch(() => {
  // Client logs may persist stderr. Avoid dumping exceptions with server data.
  process.stderr.write("[switchyard-mcp] Could not start the stdio server.\n");
  process.exit(1);
});
