import { Command } from "commander";

import { MAX_APP_INPUT } from "../core/cluster-app.js";
import { dashboardCall } from "../core/cluster-views.js";
import { UserError } from "../core/errors.js";
import { parsePort } from "../core/util.js";

function group(name: "devices" | "team", description: string) {
  const command = new Command(name)
    .description(description)
    .option("--url <origin>", "trusted HTTPS origin or loopback (required unless SWITCHYARD_DASHBOARD_URL is set)")
    .addHelpText("after", "\nSet SWITCHYARD_SESSION_COOKIE privately for owner or admin access." +
      (name === "devices" ? "\nSWITCHYARD_TEAM_TOKEN selects project access. It never falls back to an admin session." : ""));
  const send = async (body?: { action: string; [key: string]: unknown }) => {
    const scoped = name === "devices" && process.env.SWITCHYARD_TEAM_TOKEN !== undefined;
    const result = await dashboardCall(command.opts().url, scoped, name === "devices" ? "/api/devices" : "/api/team", body);
    console.log(JSON.stringify(result, null, 2));
  };
  return { command, send };
}

function hours(value: string, maximum: number) {
  if (!/^[1-9]\d{0,3}$/.test(value) || Number(value) > maximum) throw new UserError(`Use a whole number of hours from 1 to ${maximum}.`);
  return Number(value);
}

async function readInput(subject: string, limit: number) {
  if (process.stdin.isTTY) throw new UserError(`Pipe a ${subject} on standard input.`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > limit) throw new UserError(`The ${subject} is too large.`);
    chunks.push(chunk);
  }
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)); }
  catch { throw new UserError("Standard input must be UTF-8."); }
}

async function promptInput() {
  const prompt = await readInput("prompt", 128 * 1024);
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
  target("run-app <image>").description("Launch an HTTP app from Docker Hub. Portable hosts retain /data across moves.")
    .requiredOption("--port <port>", "HTTP port inside the container", parsePort)
    .option("--portable", "require a stable dashboard link and saved /data across moves")
    .action((image, { project, device, port, portable }) => send({ action: "run", projectId: project, deviceId: device, portable,
      task: { kind: "app", image, port } }));
  target("run-ai <model>").description("Submit a prompt from standard input to an approved local model")
    .action(async (model, { project, device }) => send({ action: "run", projectId: project, deviceId: device,
      task: { kind: "ai", model, prompt: await promptInput() } }));
  command.command("move <job-id>").description("Move a ready portable app with its dashboard link and /data")
    .option("--device <id>", "choose the host as an admin, removing operator control (omit to stay in the pool)")
    .action((jobId, { device }) => send({ action: "move", jobId, deviceId: device }));
  command.command("resume <job-id>").description("Resume a portable app paused when project verification expired")
    .action(jobId => send({ action: "resume", jobId }));
  command.command("request <job-id> [path]").description("Send a request to a portable app and show a short, untrusted response")
    .option("--method <method>", "GET, HEAD, POST, PUT, PATCH or DELETE", "GET")
    .option("--data-stdin", "read a UTF-8 request body from stdin (up to 64 KiB, no credentials)")
    .option("--content-type <mime>", "text/plain, application/json or application/x-www-form-urlencoded")
    .action(async (jobId, path, { method, dataStdin, contentType }) => send({
      action: "request", jobId, path: path ?? "/", method: method.toUpperCase(), contentType,
      body: dataStdin ? await readInput("request body", MAX_APP_INPUT) : undefined,
    }));
  command.command("cancel <job-id>").description("Cancel a job or stop an app and delete its saved data")
    .action(jobId => send({ action: "cancel", jobId }));
  return command;
}

export function createTeamCommand() {
  const { command, send } = group("team", "Manage project invitations and view access history as JSON");
  command.command("list").description("Show invited team members and access history").action(() => send());
  command.command("invite").description("Print a one-time project token. Store the output privately.")
    .requiredOption("--name <name>", "name of the person or agent")
    .requiredOption("--project <id>", "project ID")
    .option("--role <role>", "viewer or operator (can run and cancel pool jobs, move and use pooled apps)", "viewer")
    .option("--ttl-hours <count>", "1–720 hours", "24")
    .action(({ name, project, role, ttlHours }) => send({ action: "invite", name, projectId: project, role, ttlHours: hours(ttlHours, 720) }));
  command.command("revoke <id>").description("Revoke one team token").action(id => send({ action: "revoke", id }));
  return command;
}
