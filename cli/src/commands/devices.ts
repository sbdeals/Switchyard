import { Command } from "commander";

import { dashboardCall } from "../core/cluster-views.js";
import { UserError } from "../core/errors.js";
import { parsePort } from "../core/util.js";

function group(name: "devices" | "team", description: string) {
  const command = new Command(name)
    .description(description)
    .option("--url <origin>", "trusted HTTPS origin or loopback (default SWITCHYARD_DASHBOARD_URL or http://127.0.0.1:3001)")
    .addHelpText("after", "\nSet SWITCHYARD_SESSION_COOKIE privately for owner or admin access." +
      (name === "devices" ? "\nSWITCHYARD_TEAM_TOKEN selects project access. It never falls back to an admin session." : ""));
  const send = async (body?: { action: string; [key: string]: unknown }) => {
    const scoped = name === "devices" && process.env.SWITCHYARD_TEAM_TOKEN !== undefined;
    const url = command.opts().url ?? process.env.SWITCHYARD_DASHBOARD_URL ?? "http://127.0.0.1:3001";
    const result = await dashboardCall(url, scoped, name === "devices" ? "/api/devices" : "/api/team", body);
    console.log(JSON.stringify(result, null, 2));
  };
  return { command, send };
}

function hours(value: string, maximum: number) {
  if (!/^[1-9]\d{0,3}$/.test(value) || Number(value) > maximum) throw new UserError(`Use a whole number of hours from 1 to ${maximum}.`);
  return Number(value);
}

async function promptInput() {
  if (process.stdin.isTTY) throw new UserError("Pipe a prompt on standard input.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 128 * 1024) throw new UserError("The prompt is too large.");
    chunks.push(chunk);
  }
  const prompt = Buffer.concat(chunks).toString("utf8");
  if (!prompt.trim() || prompt.length > 64_000) throw new UserError("Pipe a prompt of 1–64,000 characters.");
  return prompt;
}

export function createDevicesCommand() {
  const { command, send } = group("devices", "Manage compute devices and project jobs as JSON");
  command.command("list").description("Show device health, projects, jobs and audit history within your scope").action(() => send());
  command.command("invite").description("Issue a one-time pairing code. Store the output privately.").action(() => send({ action: "invite" }));
  for (const action of ["approve", "configure"]) {
    const grant = command.command(action + " <device-id>")
      .description(action === "approve" ? "Approve a pending device after comparing its fingerprint" : "Replace a device's permissions and resume work")
      .requiredOption("--roles <list>", "comma-separated host, failover, pool, delegate or none")
      .requiredOption("--projects <list>", "comma-separated project IDs or none")
      .option("--ttl-hours <count>", "membership lifetime 1–8760 hours " +
        (action === "approve" ? "(omit for permanent)" : "(omit to keep current expiry)"));
    if (action === "configure") grant.option("--permanent", "remove the current expiry");
    grant.action((deviceId, { roles, projects, ttlHours, permanent }) => {
      if (permanent && ttlHours !== undefined) throw new UserError("Choose --ttl-hours or --permanent.");
      return send({
        action, deviceId, roles: roles === "none" ? [] : roles.split(","),
        projectIds: projects === "none" ? [] : projects.split(","),
        ttlHours: ttlHours === undefined ? undefined : hours(ttlHours, 8760),
        keepExpiry: action === "configure" && !permanent && ttlHours === undefined ? true : undefined,
      });
    });
  }
  command.command("drain <device-id>").description("Move work to available peers and stop new assignments")
    .action(deviceId => send({ action: "drain", deviceId }));
  command.command("revoke <device-id>").description("End a device's membership and invalidate access")
    .action(deviceId => send({ action: "revoke", deviceId }));
  const target = (name: string) => command.command(name)
    .requiredOption("--project <id>", "project ID")
    .option("--device <id>", "target one device with admin access (omit for project pool)");
  target("run-app <image>").description("Launch a stateless HTTP preview from Docker Hub")
    .requiredOption("--port <port>", "HTTP port inside the container", parsePort)
    .action((image, { project, device, port }) => send({ action: "run", projectId: project, deviceId: device,
      task: { kind: "app", image, port } }));
  target("run-ai <model>").description("Submit a prompt from standard input to an approved local model")
    .action(async (model, { project, device }) => send({ action: "run", projectId: project, deviceId: device,
      task: { kind: "ai", model, prompt: await promptInput() } }));
  command.command("cancel <job-id>").description("Cancel a job or stop a preview").action(jobId => send({ action: "cancel", jobId }));
  return command;
}

export function createTeamCommand() {
  const { command, send } = group("team", "Manage project invitations and view access history as JSON");
  command.command("list").description("Show invited team members and access history").action(() => send());
  command.command("invite").description("Print a one-time project token. Store the output privately.")
    .requiredOption("--name <name>", "name of the person or agent")
    .requiredOption("--project <id>", "project ID")
    .option("--role <role>", "viewer or operator (can run and cancel pool jobs)", "viewer")
    .option("--ttl-hours <count>", "1–720 hours", "24")
    .action(({ name, project, role, ttlHours }) => send({ action: "invite", name, projectId: project, role, ttlHours: hours(ttlHours, 720) }));
  command.command("revoke <id>").description("Revoke one team token").action(id => send({ action: "revoke", id }));
  return command;
}
