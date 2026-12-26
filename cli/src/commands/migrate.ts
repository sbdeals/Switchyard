import { basename } from "node:path";
import { Command } from "commander";

import { providers, type MigrationPlan } from "../../../dashboard/src/lib/migrations/import-types.js";
import { importMigration } from "../../../dashboard/src/lib/migrations/importer.js";
import { migrationSamples } from "../../../dashboard/src/lib/migrations/samples.js";
import { methods, targets, type Playbook } from "../../../dashboard/src/lib/migrations/playbook-types.js";
import { generatePlaybook, sampleProfile } from "../../../dashboard/src/lib/migrations/playbook.js";
import { UserError } from "../core/errors.js";
import { readPlannerFile } from "../core/planner-file.js";

interface ImportFlags {
  file?: string;
  provider?: string;
  sample?: string;
  json?: boolean;
}

interface CutoverFlags {
  method?: string;
  sample?: string | true;
  profile?: string;
  playbook?: string;
  json?: boolean;
}

// Parser diagnostics can include excerpts, filenames and credentials. Only
// explicit CLI usage and bounded file-reader messages are safe to display.
function runOffline(json: boolean | undefined, fallback: string, run: () => void): void {
  try {
    run();
  } catch (error) {
    const message = error instanceof UserError ? error.message : fallback;
    if (json) console.log(JSON.stringify({ error: message }));
    else console.error(message);
    process.exitCode = 1;
  }
}

function readImport(path: string | undefined, flags: ImportFlags): MigrationPlan {
  const file = path ?? flags.file;
  if ((path !== undefined && flags.file !== undefined) || (file !== undefined && flags.sample !== undefined)) {
    throw new UserError("Choose one config file or --sample <provider>.");
  }
  const requested = flags.sample ?? flags.provider;
  const provider = providers.find((name) => name === requested);
  if ((requested !== undefined && !provider) || (flags.provider !== undefined && provider !== flags.provider)) {
    throw new UserError(`Choose one provider from ${providers.join(", ")}.`);
  }
  if (flags.sample !== undefined && provider) return importMigration({ ...migrationSamples[provider], provider });
  if (file === undefined) throw new UserError("Provide a local config file or --sample <provider>.");
  return importMigration({ content: readPlannerFile(file), filename: basename(file), provider });
}

function printPlan(plan: MigrationPlan): void {
  const lines = [`Switchyard migration plan · ${plan.provider} · dry run`];
  for (const service of plan.services) {
    lines.push("", `${service.name} · ${service.role} · ${service.builder} · replicas ${service.replicas}`);
    if (service.dockerfile) lines.push(`  Dockerfile  ${service.dockerfile}`);
    if (service.buildCommand) lines.push(`  Build       ${service.buildCommand}`);
    if (service.startCommand) lines.push(`  Start       ${service.startCommand}`);
    if (service.ports.length) lines.push(`  Ports       ${service.ports.join(", ")}`);
    if (service.healthcheck) lines.push(`  Health      ${service.healthcheck}`);
    if (service.schedule) lines.push(`  Schedule    ${service.schedule}`);
  }
  if (plan.environment.length) lines.push("", "Environment checklist · supply values separately");
  for (const variable of plan.environment) {
    const qualifiers = [variable.required ? "required" : "optional"];
    if (variable.secret) qualifiers.push("secret");
    if (variable.reference) qualifiers.push(`reference ${variable.reference}`);
    lines.push(`  [ ] ${variable.service}.${variable.name} · ${qualifiers.join(" · ")}`);
  }
  if (plan.volumes.length) lines.push("", "Persistent storage");
  for (const volume of plan.volumes) {
    const size = volume.sizeGB === null ? "" : ` · ${volume.sizeGB} GB`;
    lines.push(`  ${volume.service} · ${volume.kind} ${volume.name ?? ""} → ${volume.mountPath ?? "review mount"}${size}`);
  }
  if (plan.warnings.length) lines.push("", "Manual review", ...plan.warnings.map((warning) => `  - ${warning}`));
  console.log(lines.join("\n"));
}

function cutover(target: string | undefined, flags: CutoverFlags): Playbook {
  if ([flags.sample, flags.profile, flags.playbook].filter((value) => value !== undefined).length > 1) {
    throw new UserError("Choose one sample, profile or generated playbook.");
  }
  const requested = typeof flags.sample === "string" ? flags.sample : target;
  if ((target !== undefined && target !== requested) || (requested !== undefined && !targets.some((name) => name === requested))) {
    throw new UserError(`Choose one target from ${targets.join(", ")}.`);
  }
  if (flags.method !== undefined && (flags.profile !== undefined || flags.playbook !== undefined ||
      requested === "app" || !methods.some((name) => name === flags.method))) {
    throw new UserError("Choose auto, dump or logical for a sample database profile.");
  }
  let book: Playbook;
  if (flags.playbook !== undefined) {
    // Never run or print commands from a submitted artifact. Regenerate every
    // step from its validated profile and require the original export format.
    const source = readPlannerFile(flags.playbook);
    const saved: unknown = JSON.parse(source);
    if (!saved || typeof saved !== "object" || !("profile" in saved)) throw new UserError("Missing playbook profile.");
    book = generatePlaybook(saved.profile);
    // Parsing alone loses duplicate keys, including shadowed commands. Compare
    // the original JSON, allowing only whitespace changes outside strings.
    const compact = source.replace(/"(?:[^"\\]|\\.)*"|\s+/g, token => token.startsWith('"') ? token : "");
    if (compact !== JSON.stringify(book)) throw new UserError("Playbook differs from the current dry run. Regenerate it from a trusted profile.");
  } else if (flags.profile !== undefined) {
    book = generatePlaybook(JSON.parse(readPlannerFile(flags.profile)));
  } else {
    book = generatePlaybook({
      ...sampleProfile, target: requested ?? sampleProfile.target, method: flags.method ?? sampleProfile.method,
    });
  }
  if (requested !== undefined && book.profile.target !== requested) throw new UserError("The profile target does not match the requested target.");
  return book;
}

function printPlaybook(book: Playbook, sample: boolean, validate: boolean): void {
  const { transferMinutes, freezeMinutes, assumptions } = book.estimate;
  const lines = [
    `Switchyard cutover · ${book.profile.target} · ${book.method} · dry run${sample ? " · sample profile" : ""}`,
    book.ready ? "Profile passed preflight. Verify each check on the actual systems." : "Blocked. Resolve preflight blockers before cutover.",
    `Estimated transfer ${transferMinutes} min · write freeze ${freezeMinutes} min`,
    assumptions, "", "Preflight",
  ];
  for (const check of book.preflight) {
    lines.push(`  [${check.status}] ${check.name} · ${check.guidance}`);
    if (check.sql) lines.push(check.sql);
  }
  if (!validate) {
    for (const [index, phase] of book.phases.entries()) {
      lines.push("", `${index + 1}. ${phase.title}`, ...phase.steps.map((step) => `  - ${step}`), ...phase.commands);
    }
    for (const check of book.verification) lines.push("", check.title, check.instructions, check.sql);
    lines.push("", "Abort criteria", ...book.abortCriteria.map((criterion) => `  - ${criterion}`));
    lines.push("", "Rollback", ...book.rollback.map((step, index) => `  ${index + 1}. ${step}`));
  }
  console.log(lines.join("\n"));
}

export function createMigrateCommand(): Command {
  const command = new Command("migrate").description("Plan service imports and rehearse cutovers offline");
  command.command("import")
    .alias("plan")
    .description("Map a provider config into a Switchyard migration plan")
    .argument("[file]", "local config file up to 64 KiB")
    .option("-f, --file <file>", "local config file instead of a positional path")
    .option("--provider <provider>", `select a provider from ${providers.join(", ")}`)
    .option("--sample <provider>", "use a built-in provider example")
    .option("--dry-run", "plan only (always enabled)")
    .option("--json", "print the sanitized plan as JSON")
    .action((file: string | undefined, flags: ImportFlags) => {
      runOffline(flags.json, "Invalid or unsupported config. Check the format and provider.", () => {
        const plan = readImport(file, flags);
        if (flags.json) console.log(JSON.stringify(plan, null, 2));
        else printPlan(plan);
      });
    });

  command.command("profile")
    .description("Print an editable sample cutover profile as JSON")
    .argument("[target]", targets.join(", "))
    .option("--method <method>", "sample database transfer method (auto, dump, logical)")
    .option("--json", "print machine-readable JSON")
    .action((target: string | undefined, flags: CutoverFlags) => {
      runOffline(flags.json, "Invalid sample profile.", () => {
        console.log(JSON.stringify(cutover(target, flags).profile, null, 2));
      });
    });

  for (const action of ["playbook", "validate"]) {
    const validate = action === "validate";
    const subcommand = command.command(action)
      .description(validate ? "Check a cutover profile or verify a generated playbook" : "Generate a cutover and rollback runbook")
      .argument("[target]", `${targets.join(", ")} (sample default ${sampleProfile.target})`)
      .option("--sample [target]", "use the built-in production profile")
      .option("--method <method>", "sample database transfer method (auto, dump, logical)")
      .option("--profile <file>", "load a local JSON profile instead of sample data")
      .option("--dry-run", "offline rehearsal only (always enabled)")
      .option("--json", "print the validated playbook as JSON");
    if (validate) subcommand.option("--playbook <file>", "verify a saved JSON playbook against its profile");
    subcommand.action((target: string | undefined, flags: CutoverFlags) => {
      runOffline(flags.json, "Invalid cutover input. Check the JSON profile and supported settings.", () => {
        const book = cutover(target, flags);
        if (flags.json) console.log(JSON.stringify(book, null, 2));
        else printPlaybook(book, flags.profile === undefined && flags.playbook === undefined, validate);
        if (!book.ready) process.exitCode = 2;
      });
    });
  }
  return command;
}
