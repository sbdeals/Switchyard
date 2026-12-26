import { Command } from "commander";

import {
  analyzeFleet, FLEET_PRESETS, FleetInputError, nodeHealth, parseFleet, sampleFleet,
  type FleetPlan, type FleetReport,
} from "../../../dashboard/src/lib/fleet-mesh/index.js";
import { UserError } from "../core/errors.js";
import { readPlannerFile, writePlannerFile } from "../core/planner-file.js";

const MAX_BYTES = 131_072;
const PRESETS = FLEET_PRESETS.join(", ");

interface FleetOptions {
  file?: string;
  sample?: string | true;
  json?: boolean;
}

function run(options: FleetOptions, action: () => string | object | undefined): void {
  try {
    const output = action();
    if (output !== undefined) console.log(typeof output === "string" ? output : JSON.stringify(output, null, 2));
  } catch (cause) {
    // JSON.parse and system errors may contain fragments of the input.
    const error = cause instanceof UserError || cause instanceof FleetInputError
      ? cause.message : "Could not parse the fleet. Check that the file contains valid fleet JSON.";
    if (!options.json) throw new UserError(error);
    console.log(JSON.stringify({ error }));
    process.exitCode = 1;
  }
}

function sample(name: FleetOptions["sample"]): FleetPlan {
  if (name === true || name === undefined) return sampleFleet();
  const preset = FLEET_PRESETS.find((item) => item === name);
  if (!preset) throw new UserError(`Choose a fleet sample from ${PRESETS}.`);
  return sampleFleet(preset);
}

function fileName(file: string | undefined, options: FleetOptions): string {
  if (file !== undefined && options.file !== undefined) throw new UserError("Specify the fleet file only once.");
  return file ?? options.file ?? "fleet.json";
}

function load(file: string | undefined, options: FleetOptions): FleetPlan {
  if (options.sample !== undefined) {
    if (file !== undefined || options.file !== undefined) throw new UserError("Choose either a file or --sample.");
    return sample(options.sample);
  }
  return parseFleet(JSON.parse(readPlannerFile(fileName(file, options), MAX_BYTES)));
}

function describePolicy({ findings, configs }: FleetReport): string {
  return [
    configs ? "Dry run complete. No critical violations." : "Critical violations block configuration export.",
    ...findings.map(({ severity, code, message, fix }) => `[${severity}] ${code}  ${message}\n  ${fix}`),
  ].join("\n");
}

function input(command: Command): Command {
  return command
    .argument("[file]", "fleet JSON file (default fleet.json)")
    .option("-f, --file <file>", "path to the fleet JSON file")
    .option("--sample [preset]", `use a built-in fleet (${PRESETS}, default hybrid)`)
    .option("--json", "print machine-readable JSON");
}

export function createFleetCommand(): Command {
  const fleet = new Command("fleet")
    .description("Plan tailnet access and tunnel ingress offline. No hosts are contacted.");

  fleet.command("sample")
    .description("Print an editable sample fleet as JSON")
    .argument("[preset]", `${PRESETS} (default hybrid)`)
    .option("--json", "print machine-readable JSON")
    .action((preset: string | undefined, options: FleetOptions) => run(options, () => sample(preset)));

  input(fleet.command("init").description("Create a fleet JSON file from a sample without overwriting files"))
    .action((file: string | undefined, options: FleetOptions) => run(options, () => {
      const plan = sample(options.sample);
      writePlannerFile(fileName(file, options), JSON.stringify(plan, null, 2) + "\n", MAX_BYTES);
      return options.json ? plan : "Fleet file created. Edit the inventory and run switchyard fleet validate.";
    }));

  input(fleet.command("inventory").description("Show node roles, capacity and heartbeat status"))
    .action((file: string | undefined, options: FleetOptions) => run(options, () => {
      const plan = load(file, options);
      const now = Date.now();
      const nodes = plan.nodes.map((node) => ({ ...node, health: nodeHealth(node, now) }));
      if (options.json) return { ...plan, nodes };
      return nodes.map((node) => [
        `${node.id}  ${node.hostname}  ${node.tailnetIp}  ${node.health}  ${node.lastSeen ?? "no heartbeat"}`,
        `  ${node.kind}  ${node.roles.join(", ")}  ${node.cpu} CPUs  ${node.ramGB} GB RAM  ${node.gpuCores} GPU cores`,
      ].join("\n")).join("\n");
    }));

  input(fleet.command("validate").description("Dry-run the policy. Critical violations exit with status 2."))
    .option("--dry-run", "analyze only (always enabled)")
    .action((file: string | undefined, options: FleetOptions) => run(options, () => {
      const report = analyzeFleet(load(file, options));
      if (!report.configs) process.exitCode = 2;
      return options.json ? report : describePolicy(report);
    }));

  input(fleet.command("generate")
    .description("Print Tailscale ACL JSON, cloudflared ingress YAML or setup commands")
    .argument("[target]", "all (JSON bundle), acl, ingress or commands", "all"))
    .action((target: string, file: string | undefined, options: FleetOptions) => run(options, () => {
      if (!["all", "acl", "ingress", "commands"].includes(target)) {
        throw new UserError("Choose a generation target from all, acl, ingress or commands.");
      }
      const report = analyzeFleet(load(file, options));
      const { configs } = report;
      if (!configs) {
        process.exitCode = 2;
        if (options.json) return { configs, findings: report.findings };
        console.error(describePolicy(report));
        return;
      }
      if (target === "acl") return configs.acl;
      if (target === "ingress") return options.json ? { ingress: configs.ingress } : configs.ingress;
      if (target === "commands") {
        if (options.json) return { commands: configs.commands, hints: configs.hints };
        console.error(configs.hints.join("\n"));
        return configs.commands.join("\n");
      }
      return configs;
    }));

  return fleet;
}
