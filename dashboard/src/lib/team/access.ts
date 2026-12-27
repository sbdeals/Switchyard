import "server-only";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { openAiSecret, sealAiSecret } from "../ai-secret";
import { containsSwitchyardCredential } from "../credential-pattern";
import { reconcileProjects, restoreProject, retireProject } from "../devices/cluster";
import { isDeviceTransport, secureDashboardRequest } from "../device-transport";
import { exclusive, metadataDirectory, writeMetadata } from "../metadata-file";
import { json, platformRoute, readJson } from "../platform/api";

const resource = z.string().regex(/^[\w-]{1,128}$/);
const invite = z.strictObject({
  action: z.literal("invite"),
  name: z.string().trim().min(1).max(80).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u).refine(value => !containsSwitchyardCredential(value)),
  role: z.enum(["viewer", "operator"]), projectId: resource, ttlHours: z.number().int().min(1).max(720),
});
const command = z.discriminatedUnion("action", [invite, z.strictObject({ action: z.literal("revoke"), id: z.uuid() })]);
const member = invite.omit({ action: true, ttlHours: true }).extend({
  id: z.uuid(), organizationId: resource, digest: z.string().regex(/^[\da-f]{64}$/),
  createdAt: z.number().int(), expiresAt: z.number().int(), revokedAt: z.number().int().optional(),
});
const audit = z.strictObject({
  organizationId: resource, actor: z.string(), target: z.string(), action: z.string(), at: z.number().int(),
});
const inventory = z.strictObject({
  organizationId: resource, verifiedAt: z.number().int(), projectIds: z.array(resource), retired: z.array(resource),
});
const schema = z.strictObject({
  version: z.literal(1), members: z.array(member), audit: z.array(audit), inventories: z.array(inventory).default([]),
});
type Ledger = z.infer<typeof schema>;
type Grant = Pick<z.infer<typeof member>, "organizationId" | "projectId" | "role" | "expiresAt"> & { actor: string };
export interface TeamSnapshot {
  members: Omit<z.infer<typeof member>, "digest" | "organizationId">[];
  audit: Omit<z.infer<typeof audit>, "organizationId">[];
}

const hash = (value: string) => createHash("sha256").update(value).digest();
const purpose = "team.grants.v1";
const denied = () => json({ error: "Access denied." }, 403);
const unavailable = () => json({ error: "Team access unavailable. Try again." }, 503);

async function load(file: string): Promise<Ledger> {
  const raw = await readFile(file, "utf8").catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  if (raw === null) return { version: 1, members: [], audit: [], inventories: [] };
  return schema.parse(JSON.parse(openAiSecret(JSON.parse(raw), purpose)));
}

// Serialize revocation with authorization AND dispatch across route bundles.
// A second process must fail closed during a write, even after interruption.
async function transact(handle: (state: Ledger, save: () => Promise<void>) => Promise<Response>) {
  const dir = metadataDirectory("team");
  const file = join(dir, hash(process.env.DOKPLOY_URL ?? "").toString("hex") + ".json");
  return exclusive(file, async () => {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const lock = await open(file + ".lock", "wx", 0o600);
    try {
      await lock.close();
      const state = await load(file);
      return await handle(state, () => writeMetadata(file, sealAiSecret(JSON.stringify(state), purpose)));
    } finally {
      await unlink(file + ".lock");
    }
  }).catch(unavailable);
}

function log(state: Ledger, organizationId: string, actor: string, action: string, target: string) {
  state.audit.unshift({ organizationId, actor, action, target, at: Date.now() });
  // One organization's traffic should never evict another's history.
  let count = 0;
  state.audit = state.audit.filter(row => row.organizationId !== organizationId || ++count <= 500);
}

// Acquire locks in the same order as a team request. Fence work even when
// there are no team grants, and fail closed if either ledger is unavailable.
type Change = { action: "sync"; projectIds: string[]; verifiedAt: number }
  | { action: "retire" | "restore"; projectId: string };

async function changeInventory(organizationId: string, change: Change) {
  if (!resource.safeParse(organizationId).success) throw new Error("Cannot verify the project organization.");
  const result = await transact(async (state, save) => {
    const now = Date.now();
    let record = state.inventories.find(item => item.organizationId === organizationId);
    if (!record) {
      record = { organizationId, projectIds: [], retired: [], verifiedAt: 0 };
      state.inventories.push(record);
    }
    if (change.action === "sync") {
      // Date the snapshot before querying Dokploy. A delayed read cannot
      // supersede a newer inventory or undo a deletion in progress.
      if (change.verifiedAt > now || now - change.verifiedAt > 60_000) return denied();
      const visible = new Set(change.projectIds);
      const retired = new Set(record.retired);
      if (change.verifiedAt < record.verifiedAt) {
        // Overlapping tabs often finish in reverse order. A matching older
        // view may use the newer one, but it cannot mutate it or extend it.
        const same = record.projectIds.length === visible.size && record.projectIds.every(id => visible.has(id));
        return same ? json({ ok: true }) : denied();
      }
      for (const id of record.projectIds) if (!visible.has(id)) retired.add(id);
      record.retired = [...retired];
      record.projectIds = change.projectIds.filter(id => !retired.has(id));
      record.verifiedAt = change.verifiedAt;
    } else {
      if (!resource.safeParse(change.projectId).success) return denied();
      if (change.action === "retire") {
        record.retired = [...new Set([...record.retired, change.projectId])];
        record.projectIds = record.projectIds.filter(id => id !== change.projectId);
      } else {
        record.retired = record.retired.filter(id => id !== change.projectId);
        await restoreProject(organizationId, change.projectId);
      }
      // A single-project operation cannot refresh other grants.
    }
    const allowed = new Set(record.projectIds);
    for (const grant of state.members) {
      if (grant.organizationId !== organizationId || grant.revokedAt) continue;
      const removed = change.action === "sync" ? !allowed.has(grant.projectId)
        : change.action === "retire" && grant.projectId === change.projectId;
      if (!removed) continue;
      grant.revokedAt = now;
      log(state, organizationId, "system", "project removed", grant.id);
    }
    await save();
    if (change.action === "sync") await reconcileProjects(organizationId, record.projectIds, change.verifiedAt);
    if (change.action === "retire") await retireProject(organizationId, change.projectId);
    return json({ ok: true });
  });
  if (!result.ok) throw new Error("Could not verify project access. Retry when device storage is available.");
}

export function retireTeamProject(organizationId: string, projectId: string) {
  return changeInventory(organizationId, { action: "retire", projectId });
}

export function restoreTeamProject(organizationId: string, projectId: string) {
  return changeInventory(organizationId, { action: "restore", projectId });
}

/** Only pass a complete inventory from a verified owner or admin. */
export function reconcileTeamProjects(organizationId: string, projectIds: string[], verifiedAt: number) {
  return changeInventory(organizationId, { action: "sync", projectIds, verifiedAt });
}

function activeProject(state: Ledger, organizationId: string, projectId: string, now: number) {
  const record = state.inventories.find(item => item.organizationId === organizationId);
  return record && now >= record.verifiedAt && now - record.verifiedAt < 86_400_000 && record.projectIds.includes(projectId);
}

export async function manageTeam(request: Request) {
  if (request.method !== "GET" && !secureDashboardRequest(request)) return denied();
  if (request.headers.has("authorization")) return denied();
  const verifiedAt = Date.now();
  return platformRoute(request, "manage", async (_, organizationId, { userId, tree }) => {
    if (!resource.safeParse(organizationId).success) return denied();
    const ids = tree.map(project => project.projectId);
    if (ids.some(id => !resource.safeParse(id).success) || new Set(ids).size !== ids.length) return denied();
    const admin = "admin:" + userId;
    if (request.method === "GET") {
      await reconcileTeamProjects(organizationId, ids, verifiedAt);
      return transact(async state => {
        const snapshot: TeamSnapshot = {
          members: state.members.filter(m => m.organizationId === organizationId)
            .map(({ id, name, projectId, role, createdAt, expiresAt, revokedAt }) =>
              ({ id, name, projectId, role, createdAt, expiresAt, revokedAt })),
          audit: state.audit.filter(row => row.organizationId === organizationId)
            .map(({ actor, at, action, target }) => ({ actor, at, action, target })),
        };
        return json(snapshot);
      });
    }
    const result = command.safeParse(await readJson(request));
    if (!result.success) return json({ error: "Choose a name, project, role and duration from 1 to 720 hours." }, 400);
    const input = result.data;
    if (input.action === "invite") {
      if (!ids.includes(input.projectId)) return denied();
      await reconcileTeamProjects(organizationId, ids, verifiedAt);
    }
    return transact(async (state, save) => {
      const now = Date.now();
      if (input.action === "revoke") {
        const grant = state.members.find(m => m.organizationId === organizationId && m.id === input.id);
        if (!grant) return denied();
        if (!grant.revokedAt) {
          grant.revokedAt = now;
          log(state, organizationId, admin, "revoked", grant.id);
          await save();
        }
        return json({ ok: true });
      }
      const { projectId, role, name, ttlHours } = input;
      if (!activeProject(state, organizationId, projectId, now)) return denied();
      const current = state.members.filter(m => m.organizationId === organizationId && !m.revokedAt && m.expiresAt > now);
      if (current.length >= 500) return json({ error: "Revoke an unused invitation first." }, 409);
      const token = "sy_team_" + randomBytes(32).toString("base64url");
      const expiresAt = now + ttlHours * 3_600_000;
      const id = randomUUID();
      state.members.unshift({ id, name, role, projectId, organizationId, createdAt: now, expiresAt,
        digest: hash(token).toString("hex") });
      let archived = 0;
      state.members = state.members.filter(m => m.organizationId !== organizationId ||
        (!m.revokedAt && m.expiresAt > now) || ++archived <= 500);
      log(state, organizationId, admin, "invited " + role, id);
      await save();
      return json({ token, expiresAt });
    });
  });
}

/** Only the devices API can use a team grant. Read the bounded body before
 * entering this lock. Never call a remote service or wait on a client in it. */
export async function withTeamAccess(
  request: Request, handle: (grant: Grant) => Promise<Response>, input?: unknown,
): Promise<Response> {
  if (!isDeviceTransport(request) || new URL(request.url).pathname !== "/api/devices") return denied();
  const digest = hash(request.headers.get("authorization")!.slice(7));
  return transact(async (state, save) => {
    const matches = state.members.filter(m => timingSafeEqual(digest, Buffer.from(m.digest, "hex")));
    if (matches.length !== 1 || matches[0].revokedAt || matches[0].expiresAt <= Date.now()) return denied();
    const { organizationId, projectId, role, id, expiresAt } = matches[0];
    if (!activeProject(state, organizationId, projectId, Date.now())) return denied();
    const actor = "team:" + id;
    const action = input && typeof input === "object" && "action" in input ? input.action : undefined;
    const write = request.method === "POST";
    const allowed = !write || (role === "operator" && (action === "run" || action === "cancel"));
    const operation = write ? (allowed ? String(action) : "write") : "list";
    if (write && allowed) {
      log(state, organizationId, actor, "requested " + operation, projectId);
      await save();
    }
    const response = allowed && expiresAt > Date.now()
      ? await handle({ actor, organizationId, projectId, role, expiresAt }).catch(unavailable)
      : denied();
    log(state, organizationId, actor, (response.ok ? "allowed " : "refused ") + operation, projectId);
    await save();
    return response;
  });
}
