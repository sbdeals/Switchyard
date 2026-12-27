import "server-only";
import { credential, digest, event, matches, newId, transaction, type Ledger, type Work } from "./ledger";
import { acceptReports, DRAIN_MS, finish, HEARTBEAT_MS, reconcile, renew, submit } from "./scheduler";
import type { Device, DeviceAction, DeviceSnapshot, Job, PollResponse, WorkerAction } from "./types";
import { denied, DeviceError, invalidCredential } from "./validation";

const PAIR_MS = 10 * 60_000;
const closed = (d: Device) => d.status === "expired" || d.status === "revoked";
type Project = DeviceSnapshot["projects"][number];
type Principal = { actor: string; organizationId: string } & (
  | { role: "admin"; projects: Project[] }
  | { role: "operator" | "viewer"; projectId: string }
);

function publicJob(job: Job, actor: string, caller: Principal): Job {
  const result = { ...job };
  if (actor !== caller.actor) delete result.result;
  if (caller.role !== "admin") delete result.deviceId;
  return result;
}

export function manage(caller: Principal, input?: DeviceAction) {
  const admin = caller.role === "admin";
  const projects = new Set(admin ? caller.projects.map(p => p.projectId) : [caller.projectId]);
  const visible = (work: Work) => !work.workbench && projects.has(work.job.projectId);
  const { organizationId, actor } = caller;
  return transaction({ organizationId }, (state, now) => {
    reconcile(state, now);
    if (!input) {
      const jobs = state.jobs.filter(visible).reverse().map(w => publicJob(w.job, w.actor, caller));
      if (!admin) return { jobs, projectId: caller.projectId, role: caller.role };
      return {
        devices: state.members.map(m => m.device), jobs, audit: state.audit, projects: caller.projects,
      } satisfies DeviceSnapshot;
    }
    if (caller.role === "viewer") throw denied();
    if (input.action === "run") {
      if (!projects.has(input.projectId) || (!admin && input.deviceId)) throw denied();
      const job = submit(state, now, actor, input.projectId, input.task, input.deviceId);
      return { job: publicJob(job, actor, caller) };
    }
    if (input.action === "cancel") {
      const work = state.jobs.find(w => visible(w) && w.job.id === input.jobId);
      if (!work || (!admin && work.preferredId)) throw denied();
      if (!work.task) throw new DeviceError("This job is already finished.", 409);
      finish(state, work, now, "cancelled", actor);
      reconcile(state, now);
      return { ok: true };
    }
    if (!admin) throw denied();
    if (input.action === "invite") {
      if (state.invitations.length >= 32 || state.members.filter(m => !closed(m.device)).length >= 64) {
        throw new DeviceError("Wait for an unused code to expire or remove a device first.", 409);
      }
      const code = credential(state, "pair");
      const expiresAt = now + PAIR_MS;
      state.invitations.push({ hash: digest(code), expiresAt });
      event(state, now, actor, "invite", "device");
      return { code, expiresAt };
    }
    const member = state.members.find(m => m.device.id === input.deviceId);
    if (!member) throw denied();
    const { device } = member;
    if (closed(device)) throw new DeviceError("This membership has ended. Pair the device again.", 409);
    switch (input.action) {
      case "revoke":
        device.status = "revoked";
        break;
      case "drain":
        if (device.status === "pending") throw new DeviceError("This device has not been approved.", 409);
        member.drainUntil = Math.min(member.drainUntil ?? Infinity, now + DRAIN_MS);
        break;
      case "approve":
      case "configure":
        if ((input.action === "approve") !== (device.status === "pending")) {
          throw new DeviceError("This membership changed. Refresh and try again.", 409);
        }
        if (input.projectIds.some(id => !projects.has(id))) throw denied();
        device.projectIds = [...new Set(input.projectIds)];
        device.roles = [...new Set(input.roles)];
        if (input.action === "approve" || !input.keepExpiry) {
          device.expiresAt = input.ttlHours ? now + input.ttlHours * 3_600_000 : undefined;
        }
        device.status = !member.disconnected && device.lastSeenAt + HEARTBEAT_MS > now ? "online" : "offline";
        member.approvedIp = device.machine.ip;
        delete member.drainUntil;
        break;
    }
    event(state, now, actor, input.action, device.id);
    reconcile(state, now);
    return { ok: true };
  });
}

function enroll(state: Ledger, now: number, code: string, input: Extract<WorkerAction, { action: "join" }>) {
  const index = state.invitations.findIndex(invite => invite.expiresAt > now && matches(code, invite.hash));
  if (index < 0) throw invalidCredential();
  state.invitations.splice(index, 1);
  if (state.members.filter(m => !closed(m.device)).length >= 64) throw new DeviceError("Device limit reached.", 409);
  const token = credential(state, "device");
  const tokenHash = digest(token);
  const fingerprint = tokenHash.slice(0, 16).toUpperCase().match(/.{4}/g)!.join("-");
  const device: Device = {
    id: newId(), name: input.name, machine: input.machine, status: "pending", fingerprint,
    roles: [], projectIds: [], lastSeenAt: now, expiresAt: now + PAIR_MS,
  };
  state.members.unshift({ device, tokenHash });
  let archived = 0;
  state.members = state.members.filter(m => !closed(m.device) || ++archived <= 32);
  event(state, now, device.id, "requested approval", device.id);
  return { token, fingerprint, deviceId: device.id };
}

export function worker(token: string, input: WorkerAction) {
  if (token.startsWith("sy_pair_") !== (input.action === "join")) throw invalidCredential();
  return transaction({ token }, (state, now) => {
    reconcile(state, now);
    if (input.action === "join") return enroll(state, now, token, input);
    const member = state.members.find(m => matches(token, m.tokenHash));
    if (!member) throw invalidCredential();
    const { device } = member;
    if (closed(device)) throw denied();
    if (input.action === "leave") {
      member.disconnected = true;
      if (device.status !== "pending") device.status = "offline";
      event(state, now, device.id, "left", device.id);
      reconcile(state, now);
      return { ok: true };
    }
    delete member.disconnected;
    device.lastSeenAt = now;
    device.machine = input.machine;
    if (device.status === "offline") device.status = member.drainUntil === undefined ? "online" : "draining";
    acceptReports(state, member, input.reports, now);
    reconcile(state, now);
    return {
      status: device.status, fingerprint: device.fingerprint, leases: renew(state, member, now), pollAfterMs: 3000,
    } satisfies PollResponse;
  });
}
