#!/usr/bin/env node
import { Command } from "commander";

import { agentCommand, agents } from "./commands/agent.js";
import { createBackupCommand } from "./commands/backup.js";
import { createBlueprintCommand } from "./commands/blueprint.js";
import { configCommand } from "./commands/config.js";
import { createDeployCommand } from "./commands/deploy.js";
import { doctorCommand } from "./commands/doctor.js";
import { downCommand } from "./commands/down.js";
import { localIngressCommand } from "./commands/local-ingress.js";
import { createLinkCommand } from "./commands/link.js";
import { logsCommand } from "./commands/logs.js";
import { mcpCommand } from "./commands/mcp.js";
import { openCommand } from "./commands/open.js";
import { statusCommand } from "./commands/status.js";
import { upCommand } from "./commands/up.js";
import { createVariablesCommand } from "./commands/variables.js";
import { UserError } from "./core/errors.js";
import { pc } from "./core/prompts.js";
import { parsePort } from "./core/util.js";
import { CLI_VERSION, VIA_NPX } from "./version.js";

const program = new Command();
const backup = createBackupCommand();

program
  .name("switchyard")
  .enablePositionalOptions()
  .hook("preAction", (_, command) => {
    // A recovery session must not reach agent launchers, npm or Docker.
    if (command.parent !== backup) delete process.env.SWITCHYARD_SESSION_COOKIE;
  })
  .description(
    "One-command install & management for the Dokploy + Switchyard stack.\n" +
      "Stands up Dokploy, registers the admin, and runs the Switchyard dashboard as a managed container.",
  )
  .version(CLI_VERSION);

program
  .command("up")
  .description("Install/converge the whole stack (idempotent — also upgrades)")
  .option("--dokploy-port <port>", "host port for Dokploy (default 3000; adopted from an existing install)", parsePort)
  .option("--dashboard-port <port>", "host port for the Switchyard dashboard (default 3001)", parsePort)
  .option("--host-ip <ip>", "pin the host IPv4 for automatic app URLs (otherwise detected each run)")
  .option("--expose", "publish the dashboard on all interfaces (login, but plain HTTP; requires confirmation)")
  .option("--skip-traefik", "don't run the Traefik proxy (domains won't route)")
  .option("--http-logs", "enable bounded HTTP request logs (default on; restores a saved opt-out)")
  .option("--no-http-logs", "stop recording visits to your sites, and turn off the HTTP Logs view")
  .option("--tag <tag>", "Switchyard image tag (default: the CLI version)")
  .option("--email <email>", "Dokploy admin email")
  .option("--password <password>", "Dokploy admin password")
  .option("--admin-name <name>", "Dokploy admin display name (default Admin)")
  .option("--headless", "never prompt; auto-generate missing credentials (implies --no-claude)")
  .option("--no-claude", "skip the Claude Code install/launch step")
  .option("--force", "install even when leftover Dokploy data volumes exist (FORCE=1)")
  .option("--yes", "assume yes for confirmations (e.g. --expose)")
  .action(upCommand);

program.command("status").description("Show stack status, container health, and URLs").action(statusCommand);

program.addCommand(createBlueprintCommand());
program.addCommand(createDeployCommand());
program.addCommand(createLinkCommand());
program.addCommand(createVariablesCommand());
program.addCommand(backup);

program
  .command("down")
  .description("Stop the control plane; deployed workloads and their volumes remain")
  .option("--purge", "delete control-plane data (leaves deployed workloads orphaned)")
  .option("--yes", "skip the confirmation prompt")
  .action(downCommand);

program
  .command("config")
  .description("Read or change persisted settings (host settings can recreate the container)")
  .argument("<action>", "list | get | set")
  .argument("[key]")
  .argument("[value]", "setting value (omit a secret to use a masked prompt or standard input)")
  .option("--no-restart", "save only; don't recreate the container")
  .option("--show-secrets", "print secret values in list/set output")
  .action(configCommand);

program
  .command("local-ingress")
  .description("Opt-in demo Traefik on alternate ports (Docker Desktop; HTTP-only, NOT real TLS)")
  .argument("<action>", "up | down")
  .action(localIngressCommand);

program.command("doctor").description("Check prerequisites and stack health (read-only)").action(doctorCommand);

program
  .command("logs")
  .description("Tail logs: switchyard (container) or dokploy (service)")
  .argument("[target]", "switchyard | dokploy", "switchyard")
  .option("-f, --follow", "follow log output")
  .action(logsCommand);

program.command("open").description("Open the dashboard in your browser").action(openCommand);

for (const agent of ["codex", "claude"] as const) {
  program
    .command(agent)
    .description(`Launch ${agents[agent].name} here (offers to install the CLI if needed)`)
    .argument("[args...]", `arguments passed through to ${agent}`)
    .passThroughOptions()
    .allowUnknownOption()
    .action((args: string[]) => agentCommand(agent, args));
}

program
  .command("mcp")
  .description("Connect an MCP client or manage scoped access")
  .argument("[action]", "serve (owner), gateway, grant, grants, revoke, connect (delegated) or docker-gateway (owner)")
  .option("--client <client>", "configure owner access for codex, claude or cursor")
  .option("--dry-run", "preview the setup without changing files")
  .option("--print", "alias for --dry-run")
  .option("--read-only", "serve with viewer access including scoped runtime status across all visible projects")
  .option("--profile <id>", "existing Docker MCP Toolkit profile for docker-gateway (local owner only)", (id, previous) => {
    if (previous !== undefined || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) {
      throw new UserError("Supply one Docker MCP profile ID from `docker mcp profile list`.");
    }
    return id;
  })
  .option("--name <label>", "identify the person or agent receiving a grant (1–80 characters)")
  .option("--project <id>", "Dokploy project ID required for each grant")
  .option("--environment <id>", "limit a grant to one environment in the project")
  .option("--role <role>", "grant viewer access (default) or operator access (also diagnostics, start, stop and restart)")
  .option("--ttl-hours <hours>", "grant lifetime in hours, 1–720 (default 24)")
  .option("--id <id>", "revoke a grant by ID from switchyard mcp grants")
  .option("--port <port>", "gateway port on 127.0.0.1 (default 3741)", parsePort)
  .option("--url <url>", "connect to the gateway (default http://127.0.0.1:3741/mcp)")
  .addHelpText("after", `
Run switchyard mcp gateway under the owner account.
Issue a 24-hour viewer token in another terminal.
  switchyard mcp grant --name teammate --project PROJECT_ID
Save the returned token now. It is displayed only once.
On a separate OS account or machine, set SWITCHYARD_MCP_TOKEN privately
and configure the agent to run switchyard mcp connect.
For remote access, forward the loopback port through SSH.

Optional Docker MCP Toolkit for trusted local owners only
  docker mcp profile list
  switchyard mcp docker-gateway --profile PROFILE_ID
Use a separate stdio client entry. Review the profile's tools and permissions
in Docker first. Switchyard grants do not restrict Docker MCP Toolkit.`)
  .action(mcpCommand);

// Commander can quote a whole flag (including its value) or an unrecognized
// subcommand. Keep static diagnostics and the backup group's own safe hints.
function protectArguments(command: Command, path = command.name()) {
  if (command === backup) return;
  command.configureOutput({
    outputError(message, write) {
      if (/^error: (unknown |command-argument value |option '[^']+' argument ')/.test(message)) {
        write(`Invalid arguments. See ${path} --help.\n`);
      } else write(message);
    },
  });
  for (const child of command.commands) protectArguments(child, path + " " + child.name());
}
protectArguments(program);

program.parseAsync().catch((err: unknown) => {
  if (err instanceof UserError) {
    console.error(`\n${pc.red("✗")} ${err.message}`);
    if (VIA_NPX && err.message.includes("`switchyard ")) {
      console.error(pc.dim("Where it says `switchyard`, type `npx switchyard-cli@latest`."));
    }
    process.exit(1);
  }
  console.error(err);
  process.exit(1);
});
