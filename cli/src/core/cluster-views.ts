import { z } from "zod";

import { containsSwitchyardCredential } from "../../../dashboard/src/lib/credential-pattern.js";
import { appLink } from "../../../dashboard/src/lib/devices/app-link.js";
import { adminRequest, credentialOrigin, teamRequest, teamToken, type DashboardRoute } from "./cluster-api.js";
import { appReply, appRequest } from "./cluster-app.js";
import { UserError } from "./errors.js";

// Allowlist every field going back to terminals and MCP clients. Device
// credentials, lease payloads, prompts and team token hashes are never views.
const audit = z.array(z.object({ at: z.number(), actor: z.string(), action: z.string(), target: z.string() }));
const role = z.enum(["viewer", "operator"]);
const job = z.object({
  id: z.string(), projectId: z.string(), kind: z.enum(["app", "ai"]), label: z.string(),
  status: z.enum(["queued", "running", "ready", "failed", "cancelled", "done"]), createdAt: z.number(),
  url: z.string().optional(), result: z.string().optional(), error: z.string().optional(),
  portable: z.literal(true).optional(), moving: z.literal(true).optional(), pooled: z.literal(true).optional(),
  paused: z.literal(true).optional(),
  savedAt: z.number().int().nonnegative().optional(), savedBytes: z.number().int().nonnegative().optional(),
});
const adminJob = job.extend({ deviceId: z.string().optional() });
const team = z.object({
  members: z.array(z.object({
    id: z.string(), projectId: z.string(), name: z.string(), role,
    createdAt: z.number(), expiresAt: z.number(), revokedAt: z.number().optional(),
  })), audit,
});
const scoped = z.object({ jobs: z.array(job), projectId: z.string(), role })
  .refine(view => view.jobs.every(entry => entry.projectId === view.projectId));
const devices = z.object({
  inventory: z.object({ automatic: z.boolean(), checkedAt: z.number().optional() }).optional(),
  devices: z.array(z.object({
    id: z.string(), name: z.string(), status: z.string(), fingerprint: z.string(),
    roles: z.array(z.string()), projectIds: z.array(z.string()),
    lastSeenAt: z.number(), expiresAt: z.number().optional(),
    machine: z.object({
      platform: z.string(), arch: z.string(), cpus: z.number(), ramBytes: z.number(), freeRamBytes: z.number(),
      diskBytes: z.number(), freeDiskBytes: z.number(), gpu: z.string().optional(), ip: z.string(), docker: z.boolean(),
      slots: z.number(), models: z.array(z.string()),
      portable: z.literal(true).optional(),
    }),
  })),
  jobs: z.array(adminJob), audit, projects: z.array(z.object({ projectId: z.string(), name: z.string() })),
});
const ok = z.object({ ok: z.literal(true) });
const endpoint = z.object({ name: z.string(), model: z.string(), kind: z.enum(["compatible", "ollama", "messages"]), url: z.string() });
const savedModel = endpoint.extend({ id: z.string(), hasKey: z.boolean() });
const ai = z.object({
  models: z.array(savedModel),
  defaultId: z.string().optional(),
  projects: z.array(z.object({ projectId: z.string(), name: z.string(), id: z.string().optional(), poolModel: z.string().optional() })),
  found: z.array(endpoint).optional(),
  drivers: z.array(z.object({ id: z.string(), name: z.string(), available: z.boolean(), subscription: z.boolean() })).optional(),
  pool: z.array(z.object({ id: z.string(), model: z.string() })).optional(),
});

function projection(path: DashboardRoute, action: string | undefined, delegated: boolean) {
  if (path === "/api/ai/connections") {
    if (action === "test") return ok.extend({ latencyMs: z.number() });
    if (action === "connect") return savedModel;
    if (action === "select" || action === "remove") return ok;
    if (!action || action === "discover") return ai;
  } else if (path === "/api/team") {
    if (!action) return team;
    if (action === "invite") return z.object({ token: z.string().regex(teamToken), expiresAt: z.number() });
    if (action === "revoke") return ok;
  } else if (path === "/api/devices") {
    if (!action) return delegated ? scoped : devices;
    if (action === "invite") return z.object({ code: z.string().regex(/^sy_pair_[\w-]{32}$/), expiresAt: z.number() });
    if (action === "run") return z.object({ job: delegated ? job : adminJob });
    if (action === "request") return appReply;
    if (["move", "resume", "cancel", "approve", "configure", "drain", "revoke"].includes(action)) return ok;
  }
  throw new UserError("Unsupported dashboard operation.");
}

export async function dashboardCall(origin: string | undefined, delegated: boolean, path: DashboardRoute,
  body?: { action: string; [key: string]: unknown }, signal?: AbortSignal): Promise<unknown> {
  if (body && containsSwitchyardCredential(JSON.stringify(body))) throw new UserError("Keep credentials out of dashboard inputs.");
  if (delegated && (path !== "/api/devices" ||
      (body && (!["run", "cancel", "move", "resume", "request"].includes(body.action) || body.deviceId !== undefined)))) {
    throw new UserError("This action requires dashboard owner or admin access.");
  }
  const schema = projection(path, body?.action, delegated);
  const base = credentialOrigin(origin);
  const wire = body?.action === "request" ? appRequest(body) : body;
  const result = delegated ? await teamRequest(base, wire, signal) : await adminRequest(base, path, wire, signal);
  const parsed = schema.safeParse(result);
  if (!parsed.success || (body?.action === "run" && (!("job" in parsed.data) || parsed.data.job.projectId !== body.projectId)) ||
      (body?.action !== "invite" && containsSwitchyardCredential(JSON.stringify(parsed.data)))) {
    throw new UserError("Unexpected dashboard response.");
  }
  const view = parsed.data;
  if (body?.action === "run" && body.portable === true &&
      (!("job" in view) || view.job.kind !== "app" || !view.job.portable)) {
    throw new UserError("The dashboard did not confirm portable hosting. Check the job before retrying.");
  }
  const jobs = "jobs" in view ? view.jobs : "job" in view ? [view.job] : [];
  for (const entry of jobs) {
    if (entry.url === undefined) continue;
    const link = appLink(entry);
    if (!link) throw new UserError("Unexpected app link in dashboard response.");
    // Only produce a display URL. No session or token is ever sent to it.
    entry.url = entry.portable ? base + link : link;
  }
  return view;
}
