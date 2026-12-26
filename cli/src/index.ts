import type { Command } from "commander";

import { createFleetCommand } from "./commands/fleet.js";
import { createMigrateCommand } from "./commands/migrate.js";

export function registerPlannerCommands(program: Command): void {
  // Commander's default diagnostics quote untrusted arguments, which can
  // include credentials pasted in place of a file name or option.
  function protectDiagnostics(command: Command): void {
    command.configureOutput({
      outputError: (_message, write) => {
        const error = "Invalid planner arguments. Check the command with --help.";
        if (process.argv.includes("--json")) console.log(JSON.stringify({ error }));
        else write(error + "\n");
      },
    });
    command.commands.forEach(protectDiagnostics);
  }
  for (const command of [createFleetCommand(), createMigrateCommand()]) {
    protectDiagnostics(command);
    program.addCommand(command);
  }
}
