import "server-only";
import { z } from "zod";
import { isDeviceTransport, secureDashboardRequest } from "../device-transport";
import { json, readBody } from "../platform/api";
import { readCheckpoint, saveCheckpoint } from "./checkpoint";
import type { Principal } from "./cluster";
import { event, matches, newId, transaction, type Ledger } from "./ledger";
import { ensureInventory } from "./refresh";
import { queue, reconcile } from "./scheduler";
import type { DeviceAction, RelayReply, RelayRequest } from "./types";
import { denied, DeviceError, encodedBytes, invalidCredential } from "./validation";

const MiB = 1024 * 1024;
const fence = { jobId: z.uuidv4(), leaseId: z.uuidv4() };
const revision = z.int().nonnegative();
const header = z.string().max(1024).regex(/^[ -~]*$/).optional();
const reply = z.strictObject({
  status: z.int().min(200).max(599).refine(n => n < 300 || n === 304 || n >= 400),
  headers: z.strictObject({ "content-type": header, "content-range": header, etag: header }),
  body: encodedBytes(4 * MiB),
});
const exchange = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("restore"), ...fence }),
  z.strictObject({ action: z.literal("next"), ...fence, revision }),
  z.strictObject({
    action: z.literal("commit"), ...fence, revision,
    archive: encodedBytes(16 * MiB).refine(s => s.startsWith("H4sI")).optional(),
    requestId: z.uuidv4().optional(), reply: reply.optional(), drain: z.literal(true).optional(),
  }).refine(c => !!c.requestId === !!c.reply && !(c.requestId && c.drain)),
]);
type Exchange = z.infer<typeof exchange>;
type RequestAction = Extract<DeviceAction, { action: "request" }>;

/** Only requests and connections are transient. The active lease, outstanding
 * request ID, increasing revision and snapshot survive restart.
 * A lost response is never automatically resubmitted to another writer. */
type Admission = { lease: string; request: RelayRequest; expiresAt: number; pooled: boolean };
type Pending = Admission & { finish(value?: RelayReply): void };
const runtime = globalThis as typeof globalThis & {
  __switchyardRelay?: { pending: Map<string, Pending>; waiting: Map<string, () => void> };
};
const { pending, waiting } = runtime.__switchyardRelay ??= { pending: new Map(), waiting: new Map() };

export function admit(caller: Principal, input: RequestAction): Promise<Admission> {
  return transaction({ organizationId: caller.organizationId }, (state, now) => {
    reconcile(state, now);
    const work = state.jobs.find(w => w.job.id === input.jobId);
    if (!work?.job.portable || !work.task || !state.projectIds.includes(work.job.projectId)) throw denied();
    if (caller.role === "admin") {
      if (!caller.projects.some(p => p.projectId === work.job.projectId)) throw denied();
    } else if (caller.role !== "operator" || caller.projectId !== work.job.projectId ||
        !(caller.expiresAt > now) || work.preferredId || work.move?.pooled === false) throw denied();
    if (!work.lease?.serving || work.job.moving) throw new DeviceError("Waiting for an app host.", 503);
    if (work.lease.requestId) throw new DeviceError("App is handling another request.", 429);
    const headers: Record<string, string> = {};
    if (input.contentType) headers["content-type"] = input.contentType;
    return {
      lease: work.lease.id, pooled: caller.role !== "admin",
      expiresAt: Math.min(now + 10_000, caller.role === "admin" ? Infinity : caller.expiresAt),
      request: { id: newId(), method: input.method, path: input.path, headers, body: input.body ?? "" },
    };
  });
}

export async function dispatch(admission: Admission): Promise<RelayReply> {
  const { lease } = admission;
  if (pending.has(lease)) throw new DeviceError("App is handling another request.", 429);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(), 40_000);
    function finish(value?: RelayReply) {
      clearTimeout(timer);
      pending.delete(lease);
      if (value) resolve(value);
      else reject(new DeviceError("No confirmed response. Check the app before submitting again.", 504));
    }
    pending.set(lease, { ...admission, finish });
    waiting.get(lease)?.();
  });
}

function host(state: Ledger, token: string, now: number) {
  const member = state.members.find(m => matches(token, m.tokenHash));
  if (!member) throw invalidCredential();
  const d = member.device;
  if (!d.machine.portable || !d.roles.includes("host") || (d.expiresAt !== undefined && d.expiresAt <= now) ||
      (d.status !== "online" && d.status !== "draining")) throw denied();
  return d.id;
}

async function exchangeOnce(token: string, input: Exchange) {
  return transaction({ token }, async (state, now) => {
    reconcile(state, now);
    const device = host(state, token, now);
    const work = state.jobs.find(w => w.job.id === input.jobId);
    const lease = work?.lease;
    if (!work?.job.portable || work.task?.kind !== "app" || !lease?.issued ||
        lease.deviceId !== device || lease.id !== input.leaseId) throw denied();
    const revision = work.revision ?? 0;
    if (input.action === "restore") {
      if (lease.restored || (revision > 0 && !work.checkpoint)) throw denied();
      const archive = await readCheckpoint(state.organizationId, work);
      if (Date.now() >= lease.expiresAt) throw denied();
      lease.restored = true;
      return { revision, archive };
    }
    if (!lease.restored || revision !== input.revision) throw denied();
    if (input.action === "next") {
      if (!lease.serving || lease.requestId) throw denied();
      if (work.job.moving) return { drain: true };
      const entry = pending.get(lease.id);
      if (!entry) return;
      if (entry.expiresAt <= now || (entry.pooled && work.preferredId)) {
        entry.finish();
        return;
      }
      lease.requestId = entry.request.id;
      return { request: entry.request };
    }

    if (lease.requestId !== input.requestId || (!lease.serving && input.drain) ||
        (!input.archive && !work.checkpoint)) throw denied();
    if (input.archive) await saveCheckpoint(state.organizationId, work, input.archive, now);
    if (Date.now() >= lease.expiresAt) throw denied();
    delete lease.requestId;
    work.revision = revision + 1;
    if (!lease.serving) {
      lease.serving = true;
      delete lease.startingUntil;
      delete work.deadline;
      delete work.retryAt;
      delete work.departing;
      work.failedOn = [];
      if (work.move && work.move.to === device) {
        if (!work.move.pooled) {
          work.preferredId = device;
          delete work.job.pooled;
        }
        delete work.move;
      }
      delete work.job.moving;
      work.job.status = "ready";
      event(state, now, device, "ready", work.job.id);
    }
    if (input.drain) {
      if (!work.move && !work.job.moving) work.departing = device;
      event(state, now, device, "handed off", work.job.id);
      queue(work, now);
      reconcile(state, now);
    }
    return { revision: work.revision };
  });
}

function waitForRequest(id: string) {
  if (waiting.has(id)) throw denied();
  if (pending.has(id)) return;
  return new Promise<void>(resolve => {
    const timer = setTimeout(wake, 2000);
    function wake() {
      clearTimeout(timer);
      waiting.delete(id);
      resolve();
    }
    waiting.set(id, wake);
  });
}

export async function relayRoute(request: Request) {
  try {
    if (!isDeviceTransport(request) || new URL(request.url).pathname !== "/api/devices/relay") throw invalidCredential();
    if (!secureDashboardRequest(request)) throw denied();
    const token = request.headers.get("authorization")!.slice(7);
    // Authenticate before reading a potentially large archive. Re-check after
    // the upload, under the same lock as move, expiry, revocation and commit.
    await transaction({ token }, (state, now) => {
      const id = host(state, token, now);
      if (!state.jobs.some(w => w.job.portable && w.lease?.issued && w.lease.deviceId === id &&
          w.lease.expiresAt > now)) throw denied();
    });
    let input: Exchange;
    try {
      input = exchange.parse(JSON.parse(await readBody(request, 27 * MiB)));
    } catch {
      throw new DeviceError("Invalid app exchange.");
    }
    await ensureInventory({ token });
    let output = await exchangeOnce(token, input);
    if (input.action === "next" && !output) {
      await waitForRequest(input.leaseId);
      output = await exchangeOnce(token, input);
    }
    const entry = pending.get(input.leaseId);
    if (input.action === "commit" && entry) {
      // A successful transaction includes syncing the checkpoint and ledger.
      if (input.requestId === entry.request.id && input.reply) entry.finish(input.reply as RelayReply);
      else if (input.drain) entry.finish();
    }
    return json(output ?? {});
  } catch (error) {
    if (error instanceof DeviceError) return json({ error: error.message }, error.status);
    return json({ error: "App storage unavailable." }, 503);
  }
}
