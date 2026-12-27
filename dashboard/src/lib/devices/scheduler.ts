import "server-only";
import { isIPv4 } from "node:net";
import type { CompletionPurpose } from "../ai-completion";
import { ComputeRouter, type ComputeWorker } from "../compute-router";
import { event, newId, type Ledger, type Member, type Placement, type Work } from "./ledger";
import type { Device, Job, Lease, Report, Task } from "./types";
import { denied, DeviceError } from "./validation";

export const HEARTBEAT_MS = 30_000;
export const DRAIN_MS = 60_000;
const START_MS = 5 * 60_000;
export const AI_MS = 120_000;
const INVENTORY_MS = 24 * 60 * 60_000;

function inventoryDeadline(state: Ledger, now: number): number {
  const verified = state.verifiedAt;
  return verified !== undefined && Number.isSafeInteger(verified) && verified <= now ? verified + INVENTORY_MS : 0;
}

export function currentInventory(state: Ledger, now: number): boolean {
  return inventoryDeadline(state, now) > now && state.pausedProjectIds === undefined;
}

function permitted(device: Device, work: Work, backup: boolean): boolean {
  if (!device.projectIds.includes(work.job.projectId)) return false;
  if (work.job.kind === "app" && !device.roles.includes("host")) return false;
  if (work.job.kind === "app" && !!work.job.portable !== !!device.machine.portable) return false;
  if (work.move?.to === device.id && !work.move.pooled) return true;
  // Pooled requests stay in their pool, even on retry. Only an explicitly
  // targeted job can fall back to a separately authorized standby.
  if (!work.preferredId) return device.roles.includes("pool");
  if (backup) return device.id !== work.preferredId && device.roles.includes("failover");
  return device.id === work.preferredId && (work.job.kind === "app" || device.roles.includes("delegate"));
}

function compatible(device: Device, task: Task) {
  return task.kind === "app" ? device.machine.docker : device.machine.models.includes(task.model);
}

function canRun(device: Device, work: Work) {
  return device.status === "online" && !!work.task && compatible(device, work.task) &&
    !work.failedOn.includes(device.id);
}

export function finish(state: Ledger, work: Work, now: number, status: "failed" | "done" | "cancelled",
  actor: string, error?: string) {
  work.job.status = status;
  if (error) work.job.error = error;
  delete work.job.url;
  delete work.job.moving;
  delete work.job.paused;
  delete work.move;
  delete work.task;
  delete work.lease;
  delete work.retiring;
  event(state, now, actor, status, work.job.id);
}

// Count queued, running and ready jobs together. A preview can keep a slot
// indefinitely, so reserve room for short-lived inference separately.
function checkCapacity(state: Ledger, work: Work) {
  const active = state.jobs.filter(w => w.task);
  if (active.length >= 64) throw new DeviceError("The device queue is full.", 409);
  const project = active.filter(w => w.job.projectId === work.job.projectId);
  // Workbench is an internal caller shared by all projects. Charge each
  // project's workbench independently, without treating it as an admin.
  const actor = (work.workbench ? project : active).filter(w => w.actor === work.actor);
  const previews = (jobs: Work[]) => jobs.filter(w => w.task?.kind === "app").length;
  if (work.task?.kind === "app" && (previews(actor) >= 2 || previews(project) >= 4)) {
    throw new DeviceError("Preview limit reached. Stop an existing preview first.", 429);
  }
  if (actor.length >= 8 || project.length >= 16) {
    throw new DeviceError("Job limit reached. Wait for a job to finish or cancel one.", 429);
  }
}

export function submit(state: Ledger, now: number, actor: string, projectId: string,
  task: Task, preferredId?: string, purpose?: CompletionPurpose, portable?: true): Job {
  if (!currentInventory(state, now) || !state.projectIds.includes(projectId)) throw denied();
  const job: Job = {
    id: newId(), projectId, kind: task.kind, label: task.kind === "app" ? task.image : task.model,
    status: "queued", createdAt: now,
  };
  const work: Work = {
    job, actor, preferredId, task, workbench: purpose !== undefined, failedOn: [],
    ...(purpose === "probe" && { probe: true }),
    deadline: now + (task.kind === "app" ? START_MS : AI_MS),
  };
  // Choose the mode before checking liveness. A missing portable host may
  // never change the request into a direct listener on another machine.
  if (task.kind === "app" && (portable || state.members.some(({ device: d }) =>
      d.status !== "revoked" && d.status !== "expired" && d.machine.portable && d.roles.includes("host") &&
      d.projectIds.includes(projectId) && (preferredId ? d.id === preferredId : d.roles.includes("pool"))))) {
    job.portable = true;
    if (!preferredId) job.pooled = true;
    job.url = "/devices/apps/" + job.id;
  }
  const primary = state.members.filter(({ device }) => device.status !== "revoked" &&
    device.status !== "expired" && permitted(device, work, false));
  if (preferredId && !primary.length) throw denied();
  if (!primary.some(({ device }) => canRun(device, work))) {
    if (!preferredId || !state.members.some(({ device }) => permitted(device, work, true) && canRun(device, work))) {
      throw new DeviceError("No approved device is online with that capability for this project.", 409);
    }
    work.recovering = true;
  }
  checkCapacity(state, work);
  event(state, now, actor, "run", job.id);
  state.jobs.push(work);
  reconcile(state, now);
  return job;
}

function updateMembership(state: Ledger, member: Member, now: number) {
  const { device } = member;
  if (device.status === "revoked" || device.status === "expired") return;
  if (device.expiresAt !== undefined && device.expiresAt <= now) {
    device.status = "expired";
    event(state, now, "system", "expired", device.id);
    return;
  }
  if (device.status === "pending") return;
  if (device.expiresAt && device.expiresAt <= now + DRAIN_MS && member.drainUntil === undefined) {
    member.drainUntil = device.expiresAt;
    event(state, now, "system", "drain", device.id);
  }
  if (device.lastSeenAt > now || device.lastSeenAt + HEARTBEAT_MS <= now) device.status = "offline";
  if (device.status !== "offline" && member.drainUntil !== undefined) device.status = "draining";
}

function until(member: Member, work: Work, now: number): number {
  return Math.min(now + HEARTBEAT_MS, member.device.lastSeenAt + HEARTBEAT_MS,
    member.device.expiresAt ?? Infinity, member.drainUntil ?? Infinity, work.deadline ?? Infinity);
}

function stillValid(member: Member | undefined, work: Work, lease: Placement, now: number): boolean {
  if (!member || !work.task || lease.expiresAt <= now || until(member, work, now) <= now) return false;
  const { device } = member;
  if (lease.url && !lease.url.startsWith("http://127.0.0.1:") &&
      (device.machine.ip !== member.approvedIp || !lease.url.startsWith(`http://${device.machine.ip}:`))) return false;
  return (device.status === "online" || (device.status === "draining" && !!lease.issued)) &&
    compatible(device, work.task) &&
    (permitted(device, work, false) || (!!work.recovering && permitted(device, work, true)));
}

export function queue(work: Work, now: number) {
  delete work.lease;
  work.recovering = true;
  if (work.checkpoint) {
    // Preserve the link and all saved data when no standby is available.
    work.job.moving = true;
    work.job.status = "queued";
    delete work.job.deviceId;
    return;
  }
  work.deadline ??= now + START_MS;
  work.job.status = work.retiring ? "ready" : "queued";
  work.job.deviceId = work.retiring?.deviceId;
  if (!work.job.portable) work.job.url = work.retiring?.url;
}

function releaseRetiring(work: Work) {
  delete work.retiring;
  delete work.job.url;
  work.job.deviceId = work.lease?.deviceId;
  work.job.status = work.lease ? "running" : "queued";
}

/** The ledger is authoritative across restarts. Hydrate router capacity from
 * its live holds, then persist the router's unique reservation ID as the
 * fencing credential. Numeric router fences alone reset on process restart. */
function assign(state: Ledger, work: Work, used: Map<string, number>, now: number) {
  // A target can go away while the job is still waiting for a free slot.
  if (work.preferredId && !work.recovering &&
      !state.members.some(({ device }) => permitted(device, work, false) && canRun(device, work))) {
    work.recovering = true;
  }
  if (work.checkpoint && work.retryAt && work.retryAt <= now) {
    work.failedOn = [];
    delete work.retryAt;
  }
  const rank = (d: Device) => (permitted(d, work, false) ? 0 : 2) + (used.get(d.id) ?? 0) / d.machine.slots;
  const candidates: ComputeWorker[] = state.members.map(m => m.device)
    .filter(d => canRun(d, work) && d.id !== work.retiring?.deviceId && d.id !== work.departing &&
      (!work.move || d.id === work.move.to) &&
      (permitted(d, work, false) || (work.recovering && permitted(d, work, true))))
    .sort((a, b) => rank(a) - rank(b))
    .map(d => ({
      id: d.id, name: d.id, endpoint: "", models: d.machine.models,
      kind: "tailscale-cluster", locality: "local", status: "online",
      lastHeartbeatAt: new Date(d.lastSeenAt).toISOString(), heartbeatTtlMs: HEARTBEAT_MS,
      maxSlots: d.machine.slots, activeSlots: used.get(d.id) ?? 0,
      costPer1kTokensMicroUsd: 0, supportsDataClasses: ["internal"],
    }));
  if (!candidates.length) {
    if (work.checkpoint) {
      if (work.failedOn.length) work.retryAt ??= now + HEARTBEAT_MS;
      return;
    }
    if (work.failedOn.length && !work.retiring) {
      finish(state, work, now, "failed", "system", "The device could not complete this request.");
    }
    return;
  }
  const router = new ComputeRouter({ workers: candidates, budgetMicroUsd: 0, now: () => now });
  const route = router.routeEnvelope({ id: work.job.id, dataClass: "internal" }, { estimatedCostMicroUsd: 0 });
  if (!route.allowed) {
    if (work.checkpoint && work.failedOn.length) work.retryAt ??= now + HEARTBEAT_MS;
    return;
  }
  const deviceId = route.worker.id;
  const member = state.members.find(m => m.device.id === deviceId)!;
  work.lease = { id: route.reservation.reservationId, deviceId, expiresAt: until(member, work, now) };
  if (work.job.portable) work.lease.startingUntil = now + START_MS;
  used.set(deviceId, (used.get(deviceId) ?? 0) + 1);
  if (!work.retiring) {
    work.job.deviceId = deviceId;
    work.job.status = "running";
  }
  event(state, now, deviceId, work.recovering ? "reassigned" : "assigned", work.job.id);
}

/** Run on every read and write, including BEFORE accepting any heartbeat.
 * Never revive an expired lease by first updating its worker's lastSeenAt. */
export function reconcile(state: Ledger, now: number) {
  state.invitations = state.invitations.filter(invite => invite.expiresAt > now);
  // Health and pairing remain available while project access is paused.
  // The normal cancellation path below withdraws old links and placements.
  if (!currentInventory(state, now) && state.projectIds.length) {
    state.pausedProjectIds = state.projectIds;
    state.projectIds = [];
    event(state, now, "system", "project access paused", "inventory");
  }
  const projects = new Set(state.projectIds);
  const members = new Map<string, Member>();
  for (const member of state.members) {
    updateMembership(state, member, now);
    members.set(member.device.id, member);
  }
  const used = new Map<string, number>();
  function hold(work: Work, placement: Placement): boolean {
    const member = members.get(placement.deviceId);
    const count = used.get(placement.deviceId) ?? 0;
    if (!member || count >= member.device.machine.slots || !stillValid(member, work, placement, now)) return false;
    used.set(placement.deviceId, count + 1);
    return true;
  }
  for (const work of state.jobs) {
    if (!work.task) continue;
    if (!projects.has(work.job.projectId)) {
      if (work.checkpoint && state.pausedProjectIds?.includes(work.job.projectId)) {
        queue(work, now);
        delete work.move;
        delete work.job.moving;
        work.job.paused = true;
        continue;
      }
      finish(state, work, now, "cancelled", "system");
      continue;
    }
    if (work.job.paused) continue;
    if (work.deadline && now >= work.deadline) {
      finish(state, work, now, "failed", "system", "The device request timed out.");
      continue;
    }
    if (work.retiring) {
      if (!hold(work, work.retiring)) {
        releaseRetiring(work);
      } else if (members.get(work.retiring.deviceId)?.device.status === "online") {
        // An admin resumed the still-healthy host before handoff. Keep its
        // existing link, fence the replacement and clear the startup timeout.
        work.lease = work.retiring;
        delete work.retiring;
        delete work.deadline;
        continue;
      }
    }
    if (work.move) {
      const target = members.get(work.move.to)?.device;
      if (!target || !permitted(target, work, false) || !canRun(target, work) || work.move.until <= now) {
        event(state, now, "system", "move interrupted", work.job.id);
        if (work.lease?.deviceId === work.move.to) queue(work, now);
        delete work.move;
        if (work.lease?.serving && !work.lease.drainRequested) delete work.job.moving;
      }
    }
    if (work.lease) {
      if (work.lease.startingUntil && now >= work.lease.startingUntil) {
        work.failedOn.push(work.lease.deviceId);
        queue(work, now);
      } else if (!hold(work, work.lease)) {
        queue(work, now);
      } else if (work.lease.serving) {
        // An admin can resume the device until the worker actually receives
        // a drain. Once sent, wait for its final commit or heartbeat expiry.
        if (work.move || work.lease.drainRequested || members.get(work.lease.deviceId)?.device.status === "draining") {
          work.job.moving = true;
        } else delete work.job.moving;
      } else if (work.lease.url && members.get(work.lease.deviceId)?.device.status === "draining") {
        // Keep an already serving app alive during replacement startup. The
        // backup's first healthy report or the drain deadline ends this hold.
        work.retiring = work.lease;
        queue(work, now);
      }
    }
  }
  for (const work of state.jobs) {
    // Reserve the destination until its lease can be assigned. A second
    // move or unrelated dispatch may not steal the last slot during drain.
    if (work.move && work.lease && work.lease.deviceId !== work.move.to) {
      const occupied = used.get(work.move.to) ?? 0;
      const capacity = members.get(work.move.to)?.device.machine.slots ?? 0;
      if (occupied >= capacity) {
        // A new heartbeat may reduce capacity after the reservation. Existing
        // leases take precedence. Don't drain a healthy source into a full host.
        event(state, now, "system", "move interrupted", work.job.id);
        delete work.move;
        if (work.lease.serving && !work.lease.drainRequested &&
            members.get(work.lease.deviceId)?.device.status === "online") delete work.job.moving;
      } else {
        used.set(work.move.to, occupied + 1);
      }
    }
  }
  for (const work of [...state.jobs].sort((a, b) => Number(!!b.move) - Number(!!a.move))) {
    if (work.task && !work.job.paused && !work.lease && projects.has(work.job.projectId)) assign(state, work, used, now);
  }
  // Keep all active jobs. Private inference results have a much shorter life
  // and are removed immediately after the originating request consumes them.
  let history = 0;
  state.jobs = state.jobs.reverse().filter(w => w.workbench ? projects.has(w.job.projectId) && (w.deadline ?? 0) > now :
    !!w.task || ++history <= 50).reverse();
}

function appUrl(member: Member, port: number, lan?: boolean) {
  const { ip } = member.device.machine;
  if (!lan) return `http://127.0.0.1:${port}`;
  // A worker never supplies a URL, DNS name or navigation path. A LAN
  // address must be the private IPv4 address seen at explicit approval.
  if (ip !== member.approvedIp || !isIPv4(ip)) return;
  const [a, b] = ip.split(".").map(Number);
  if (a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b < 32) ||
      (a === 100 && b >= 64 && b < 128)) return `http://${ip}:${port}`;
}

export function acceptReports(state: Ledger, member: Member, reports: Report[], now: number) {
  const id = member.device.id;
  for (const report of reports) {
    const work = state.jobs.find(w => w.job.id === report.jobId);
    if (work?.retiring?.deviceId === id && work.retiring.id === report.leaseId) {
      // A draining app can stop serving before its successor is healthy.
      // Its last report must never overwrite or fail the successor.
      if (report.status === "failed" ||
          (report.status === "ready" && appUrl(member, report.port, report.lan) !== work.retiring.url)) {
        releaseRetiring(work);
      }
      continue;
    }
    const lease = work?.lease;
    // Discard revoked/stale results, even when this is a retry by the same
    // machine. Repeated reports after a lost HTTP response are harmless.
    if (!work?.task || !lease?.issued || lease.deviceId !== id || lease.id !== report.leaseId ||
        !stillValid(member, work, lease, now)) continue;
    if (report.status === "failed") {
      work.failedOn.push(id);
      event(state, now, id, "attempt failed", work.job.id);
      queue(work, now);
    } else if (report.status === "done" && work.task.kind === "ai") {
      // Older workers can send full replies even for a connection check.
      work.job.result = work.probe ? "OK" : report.result;
      finish(state, work, now, "done", id);
    } else if (report.status === "ready" && work.task.kind === "app" && !work.job.portable) {
      const url = appUrl(member, report.port, report.lan);
      if (!url || (lease.url && lease.url !== url)) {
        work.failedOn.push(id);
        event(state, now, id, "attempt failed", work.job.id);
        queue(work, now);
        continue;
      }
      if (!lease.url) event(state, now, id, "ready", work.job.id);
      lease.url = url;
      work.job.url = url;
      work.job.deviceId = id;
      work.job.status = "ready";
      delete work.retiring;
      delete work.deadline;
    }
  }
}

export function renew(state: Ledger, member: Member, now: number, supportsProbe: boolean): Lease[] {
  const leases: Lease[] = [];
  if (!currentInventory(state, now)) return leases;
  for (const work of state.jobs) {
    if (!work.task) continue;
    for (const placement of [work.lease, work.retiring]) {
      if (placement?.deviceId !== member.device.id || !stillValid(member, work, placement, now)) continue;
      const expiresAt = Math.min(until(member, work, now), inventoryDeadline(state, now));
      placement.expiresAt = expiresAt;
      // Old workers reject unknown fields. Pin the task on first issue, even
      // if a proxy starts stripping the capability header between heartbeats.
      if (!placement.issued && supportsProbe && work.probe) placement.probe = true;
      placement.issued = true;
      const task: Lease["task"] = placement.probe && work.task.kind === "ai"
        ? { ...work.task, probe: true } : work.job.portable && work.task.kind === "app"
          ? { ...work.task, portable: true } : work.task;
      leases.push({ jobId: work.job.id, leaseId: placement.id, task, expiresAt, ttlMs: expiresAt - now });
    }
  }
  return leases;
}

/** Record an intent without issuing two leases. The old writer remains the
 * sole owner until its final snapshot, failure or expiry fences it. */
export function moveApp(state: Ledger, work: Work, deviceId: string | undefined, actor: string, now: number) {
  const from = work.lease?.deviceId;
  if (!work.job.portable || !from || !work.lease?.serving || work.job.moving || !work.checkpoint) {
    throw new DeviceError("Choose a running portable app that is not already moving.", 409);
  }
  if (!deviceId && work.preferredId) throw denied();
  const target = state.members.map(m => m.device).find(d =>
    d.id !== from && (deviceId ? d.id === deviceId : d.roles.includes("pool")) &&
    d.roles.includes("host") && d.projectIds.includes(work.job.projectId) &&
    d.status === "online" && d.machine.docker && d.machine.portable &&
    state.jobs.filter(w => w.lease?.deviceId === d.id || w.retiring?.deviceId === d.id || w.move?.to === d.id).length < d.machine.slots);
  if (!target) throw new DeviceError("No other approved app host has a free slot for this project.", 409);
  work.failedOn = [];
  work.move = { from, to: target.id, pooled: !deviceId, until: now + START_MS };
  work.job.moving = true;
  event(state, now, actor, "move requested", work.job.id);
}
