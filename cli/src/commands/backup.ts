import { Command } from "commander";

import { UserError } from "../core/errors.js";
import { recoveryClient } from "../core/recovery.js";
import type { RecoveryRequest } from "../core/recovery-transport.js";

interface BackupOptions {
  env?: NodeJS.ProcessEnv;
  request?: RecoveryRequest;
  input?: AsyncIterable<Uint8Array | string>;
  log?: (line: string) => void;
}

export function createBackupCommand(options: BackupOptions = {}): Command {
  const log = options.log ?? console.log;
  const client = () => recoveryClient(options.env ?? process.env, options.request);
  const command = new Command("backup")
    .alias("dr")
    // Commander normally repeats an unrecognized option, including its value.
    .configureOutput({ outputError: (_, write) => write("Use switchyard backup schedules, rotations or pitr --dry-run.\n") })
    .description("Inspect backup schedules, restore readiness and managed key rotation")
    .addHelpText("after", "\nUse SWITCHYARD_DASHBOARD_URL for the HTTPS dashboard origin and SWITCHYARD_SESSION_COOKIE for the sealed switchyard_session value.");

  command.command("schedules").description("List backup schedules in UTC").action(async () => {
    const schedules = await client().schedules();
    if (!schedules.length) log("No backup schedules.");
    for (const { kind, target, cron, enabled, keep, status } of schedules) {
      log(`${kind} ${target} | ${cron} UTC | keep ${keep} | ${enabled ? "enabled" : "paused"} | ${status}`);
    }
  });

  command.command("rotations").description("Show key rotation stages and active versions").action(async () => {
    const rotations = await client().rotations();
    if (!rotations.length) log("No managed key rotations.");
    for (const { name, stage, activeVersion } of rotations) {
      log(`${name} | ${stage} | active version ${activeVersion}`);
    }
  });

  command.command("pitr")
    .description("Check a point-in-time restore manifest from standard input without changing any data")
    .requiredOption("--dry-run", "verify only, e.g. switchyard backup pitr --dry-run < manifest.json")
    .action(async () => {
      if (!options.input && process.stdin.isTTY) throw new UserError("Pipe a JSON restore manifest into standard input.");
      const report = await client().dryRun(options.input ?? process.stdin);
      log(`Dry run for ${report.segments} part(s). Need ${report.requiredBytes} bytes, ${report.availableBytes} available.`);
      for (const { label, passed } of report.checks) log(`${passed ? "PASS" : "FAIL"}  ${label}`);
      if (!report.ready) throw new UserError("Restore checks failed. No data was restored.");
      log("Restore checks passed. No data was restored.");
    });
  return command;
}
