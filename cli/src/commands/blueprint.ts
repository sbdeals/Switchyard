import { open, writeFile } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import { Command } from "commander";

import {
  applyBlueprint, BlueprintError, defaultEnvironmentId, prepareBlueprint, type BlueprintPreview,
} from "../blueprint/index.js";
import { loadConfig } from "../core/config.js";
import { UserError } from "../core/errors.js";
import { linkedEnvironment, readLink, type Project } from "../core/link.js";
import { askConfirm } from "../core/prompts.js";
import { connectDeployClient } from "./deploy.js";

interface BlueprintFlags {
  describe?: string;
  input?: string[];
  json?: boolean;
  out?: string;
  project?: string;
  env?: string;
  deploy?: boolean;
  yes?: boolean;
}

type Operation = "validate" | "plan" | "apply";

export function createBlueprintCommand(): Command {
  const group = new Command("blueprint").description("Describe, preview and provision a Switchyard stack");
  const command = (operation: Operation, description: string) => {
    const cmd = group.command(operation).description(description)
      .argument(operation === "plan" ? "[file]" : "<file>", "JSON or YAML blueprint")
      .option("--json", "print machine-readable results");
    if (operation !== "validate") {
      cmd.option("--input <key=value>", "set a blueprint input (repeatable)",
        (entry: string, previous: string[]) => [...previous, entry], []);
    }
    return cmd.action((file, flags) => runBlueprint(operation, file, flags));
  };

  command("validate", "Check a blueprint without contacting Dokploy");
  command("plan", "Preview a blueprint without provisioning resources")
    .option("--describe <prompt>", "generate a blueprint from a description instead of a file")
    .option("--out <file>", "save the reusable blueprint as YAML or .json");
  command("apply", "Create resources from a blueprint")
    .option("--project <id|name>", "target project (default: linked project or the only project)")
    .option("--env <id|name>", "target environment in the selected project")
    .option("--deploy", "queue deployments after provisioning")
    .option("--yes", "skip confirmation (required with --json or without a terminal)");
  return group;
}

function inputsFromFlags(entries: string[] = []): Record<string, string> {
  const inputs: Record<string, string> = Object.create(null);
  for (const entry of entries) {
    const equals = entry.indexOf("=");
    if (equals < 1) throw new UserError("Supply each input as --input key=value.");
    const key = entry.slice(0, equals);
    if (Object.hasOwn(inputs, key)) throw new UserError("Supply each --input key only once.");
    inputs[key] = entry.slice(equals + 1);
  }
  return inputs;
}

async function readBlueprint(file: string): Promise<string> {
  try {
    const handle = await open(file);
    try {
      // Enforce the engine's character limit before allocating an entire file.
      const chunks: string[] = [];
      let size = 0;
      for await (const chunk of handle.createReadStream({ encoding: "utf8", autoClose: false })) {
        size += chunk.length;
        if (size > 512_000) throw new UserError("Blueprint exceeds 512,000 characters.");
        chunks.push(chunk);
      }
      return chunks.join("");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof UserError) throw error;
    throw new UserError("Could not read the blueprint file. Check its path and permissions.");
  }
}

async function saveBlueprint(file: string, { blueprint, yaml }: BlueprintPreview): Promise<void> {
  // Export the template only. Neither supplied inputs nor runtime values belong in it.
  const data = /\.json$/i.test(file) ? JSON.stringify(blueprint, null, 2) + "\n" : yaml;
  try {
    await writeFile(file, data, { mode: 0o600, flag: "wx" });
  } catch {
    throw new UserError("Could not save the blueprint. Choose a new, writable path for --out.");
  }
}

// Imported and model-authored text cannot redraw the confirmation prompt.
function line(text: string): string {
  return stripVTControlCharacters(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
}

function printPreview({ blueprint, plan }: BlueprintPreview): void {
  const print = (message: string) => console.log(line(message));
  print(`${blueprint.name} — ${plan.resources.length} resources`);
  for (const resource of plan.resources) {
    const source = resource.source;
    const image = source?.type === "docker" ? source.image
      : source?.type === "github" ? source.repo : resource.dockerImage;
    const details = [resource.role ?? resource.kind, image, resource.port && `port ${resource.port}`];
    print(`  ${resource.id} (${details.filter(Boolean).join(", ")})`);
    if (source?.type === "compose") for (const row of source.yaml.split("\n")) print(`    ${row}`);
    for (const domain of resource.domains) print(`    ${domain.https ? "https" : "http"}://${domain.host}${domain.path} → ${domain.port}`);
    for (const v of resource.volumes ?? []) print(`    ${v.name} → ${v.mountPath}`);
    const check = resource.healthCheck;
    if (check) print(`    Health check ${check.port}${check.path} every ${check.intervalSeconds}s`);
    for (const { key, value } of resource.env) print(`    ${key}=${value}`);
  }
  for (const wire of plan.connections) print(`  ${wire.from} → ${wire.to} ${wire.label ?? wire.envVar ?? ""}`);
  for (const [index, step] of plan.steps.entries()) print(`${index + 1}. ${step.label}`);
  for (const warning of plan.warnings) print(`Warning: ${warning}`);
  if (!plan.readyToDeploy) print(`Missing required inputs: ${plan.missingInputs.join(", ")}`);
}

async function resolveTarget(projects: Project[], flags: BlueprintFlags) {
  const link = flags.project === undefined ? await readLink() : undefined;
  const linked = link && linkedEnvironment(projects, link);
  const matches = linked ? [linked.project] : projects.filter((p) =>
    flags.project === undefined || p.projectId === flags.project || p.name === flags.project);
  if (matches.length !== 1 || !matches[0]?.projectId ||
      projects.filter((p) => p.projectId === matches[0]!.projectId).length !== 1) {
    throw new UserError("Select one existing project with --project <id|name>.");
  }
  const project = matches[0];
  const environments = project.environments;
  const selected = flags.env === undefined
    ? linked?.environment.environmentId ?? defaultEnvironmentId(environments)
    : flags.env;
  const candidates = environments.filter((e) => e.environmentId === selected || (flags.env !== undefined && e.name === selected));
  if (candidates.length !== 1 || !candidates[0]?.environmentId ||
      !defaultEnvironmentId(projects.flatMap((p) => p.environments), candidates[0].environmentId)) {
    throw new UserError("Select one existing environment in this project with --env <id|name>.");
  }
  return { project, environment: candidates[0] };
}

async function provision(preview: BlueprintPreview, inputs: Record<string, string>, flags: BlueprintFlags) {
  if (!preview.plan.readyToDeploy) {
    throw new UserError(`Missing required inputs: ${preview.plan.missingInputs.join(", ")}. Supply each with --input key=value.`);
  }
  if (!flags.yes && (flags.json || !process.stdin.isTTY || !process.stdout.isTTY)) {
    throw new UserError("Applying a blueprint with --json or without a terminal requires --yes.");
  }
  if ([flags.project, flags.env].some((value) => value !== undefined && !value.trim())) {
    throw new UserError("Project and environment names must not be empty.");
  }
  const { config, path } = loadConfig();
  const client = await connectDeployClient(config, path);
  const projects = await client.request<Project[]>("project.all");
  const { project, environment } = await resolveTarget(projects, flags);
  if (!flags.json) printPreview(preview);
  if (!flags.yes && !await askConfirm({
    message: line(`${flags.deploy ? "Create and deploy" : "Create"} these resources in ${project.name}/${environment.name}?`),
    initialValue: false,
  })) {
    console.log("Nothing changed.");
    return;
  }
  const result = await applyBlueprint({
    blueprint: preview.blueprint, inputs, environmentId: environment.environmentId, autoDeploy: !!flags.deploy,
    scope: { projectId: project.projectId, projects },
  }, client.request);
  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const step of result.steps) console.log(line(`${step.status} — ${step.label}`));
    if (result.ok) {
      console.log(flags.deploy ? "Provisioned and queued deployments." : "Provisioned. Deploy from the dashboard when ready.");
      for (const note of result.postDeployNotes) {
        console.log(note.split("\n").map((row, index) => line((index ? "    " : "  - ") + row)).join("\n"));
      }
    } else {
      console.error(line(result.error ?? "Provisioning failed."));
      for (const item of result.rollback ?? []) console.error(line(`  - ${item}`));
    }
  }
  if (!result.ok) process.exitCode = 1;
}

async function runBlueprint(operation: Operation, file: string | undefined, flags: BlueprintFlags) {
  try {
    if ((file === undefined) === (flags.describe === undefined)) {
      throw new UserError("Supply either a blueprint file or --describe <prompt>.");
    }
    const inputs = inputsFromFlags(flags.input);
    const preview = await prepareBlueprint({
      prompt: flags.describe, blueprint: file === undefined ? undefined : await readBlueprint(file), inputs,
    });
    if (operation === "validate") {
      console.log(flags.json ? JSON.stringify({ valid: true, errors: [] }) : line(`Valid blueprint: ${preview.blueprint.name}`));
    } else if (operation === "plan") {
      if (flags.out !== undefined) await saveBlueprint(flags.out, preview);
      if (flags.json) console.log(JSON.stringify(preview, null, 2));
      else printPreview(preview);
    } else {
      await provision(preview, inputs, flags);
    }
  } catch (error) {
    const message = error instanceof BlueprintError || error instanceof UserError
      ? error.message : "Blueprint operation failed. Check the file and Dokploy access.";
    if (!flags.json) throw new UserError(line(message));
    const errors = error instanceof BlueprintError ? error.errors : [{ path: "", message }];
    const status = operation === "validate" ? { valid: false } : { ok: false };
    console.log(JSON.stringify({ ...status, error: message, errors }));
    process.exitCode = 1;
  }
}
