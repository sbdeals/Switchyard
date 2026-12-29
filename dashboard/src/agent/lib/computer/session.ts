/** One approved Talk turn, kept alive only while Windows shows its stop control. */
import "server-only";
import { randomUUID } from "node:crypto";
import { publish } from "../core/live";
import { Refusal } from "../core/route";
import { getSettings } from "../core/settings";
import { chosenBrain, modelKey } from "../models/brain";
import { listControllers } from "./settings";

export type GrantScope = {
  controller: "computer"; revision: string; permissionRevision?: string;
  conversationId: string; turnId: string; model: string;
};
type Grant = {
  id: string;
  scope: GrantScope;
  lastReady: number;
  deadline: number;
  timer?: ReturnType<typeof setTimeout>;
  stop: AbortController;
  detach: () => void;
  cancel: () => void;
  ready: () => void;
  refuse: (error: Refusal) => void;
};

// The worker and Next route can be separate bundles in the same process.
type Tasks = { current?: Grant; ended: Set<string> };
const shared = globalThis as typeof globalThis & { __switchyardDesktopTask?: Tasks };
const tasks: Tasks = shared.__switchyardDesktopTask ??= { ended: new Set<string>() };
const changed = () => publish({ type: "settings", area: "computer-use" });
const stopped = () => new Refusal("Computer access ended. Start a new request to use the desktop.", 409);
const waitingMs = 12_000;
const heartbeatMs = 8_000;

function permitted(scope: GrantScope) {
  const brain = chosenBrain();
  return getSettings("assistant").on && brain && modelKey(brain) === scope.model &&
    listControllers().some(c => c.controller === "computer" && c.taskMode === true &&
      c.revision === scope.revision && c.permissionRevision === scope.permissionRevision);
}

function rememberEnd(turnId: string) {
  tasks.ended.add(turnId);
  // The owning turn signal also prevents late work after a turn is gone.
  if (tasks.ended.size > 1024) tasks.ended.delete(tasks.ended.values().next().value!);
}

function end(grant: Grant, cancel: boolean, why = stopped()) {
  if (tasks.current !== grant) return;
  tasks.current = undefined;
  rememberEnd(grant.scope.turnId);
  clearTimeout(grant.timer);
  grant.detach();
  grant.stop.abort();
  if (!grant.lastReady) grant.refuse(why);
  changed();
  if (cancel) grant.cancel();
}

function expire(grant: Grant) {
  end(grant, true, new Refusal(grant.lastReady
    ? "Windows stopped confirming computer access."
    : "Open the Windows app so it can show the stop control, then ask again.", 409));
}

function arm(grant: Grant, duration: number) {
  clearTimeout(grant.timer);
  grant.deadline = Date.now() + duration;
  grant.timer = setTimeout(() => expire(grant), duration);
  grant.timer.unref?.();
}

function current() {
  const grant = tasks.current;
  if (!grant) return;
  // Timers can run late if the computer sleeps or the event loop is busy.
  if (Date.now() >= grant.deadline) { expire(grant); return; }
  try {
    if (permitted(grant.scope)) return grant;
  } catch {
    // A missing vault or unavailable settings must also stop active input.
  }
  end(grant, true);
}

/** Called only after the gateway consumes the approval for this exact turn. */
export async function beginGrant(scope: GrantScope, signal: AbortSignal, cancel: () => void): Promise<void> {
  if (current()) throw new Refusal("Another task is using the desktop. Stop it or wait for it to finish.", 409);
  if (scope.controller !== "computer" || !scope.turnId?.trim() || !scope.conversationId?.trim() ||
      !scope.revision?.trim() || !scope.model?.trim() || !process.env.SWITCHYARD_SESSION_SECRET ||
      signal.aborted || tasks.ended.has(scope.turnId) || !permitted(scope)) throw stopped();
  await new Promise<void>((ready, refuse) => {
    const aborted = () => end(grant, false);
    const grant: Grant = {
      // Windows compares the prefix with its pairing receipt before signing.
      id: `${scope.revision}.${randomUUID()}`, scope: { ...scope }, lastReady: 0, deadline: 0,
      stop: new AbortController(), ready, refuse, cancel, detach: () => signal.removeEventListener("abort", aborted),
    };
    tasks.current = grant;
    signal.addEventListener("abort", aborted, { once: true });
    arm(grant, waitingMs);
    changed();
  });
  if (!hasGrant(scope)) throw stopped();
}

export function grantSignal(scope: GrantScope): AbortSignal | null {
  const grant = current();
  if (!grant?.lastReady) return null;
  const owner = grant.scope;
  return owner.turnId === scope.turnId && owner.conversationId === scope.conversationId &&
    owner.model === scope.model && owner.controller === scope.controller && owner.revision === scope.revision &&
    owner.permissionRevision === scope.permissionRevision ? grant.stop.signal : null;
}

export const hasGrant = (scope: GrantScope) => grantSignal(scope) !== null;

export function clearGrant(turnId: string) {
  rememberEnd(turnId);
  if (tasks.current?.scope.turnId === turnId) end(tasks.current, false);
}

export function revokeGrant() {
  if (tasks.current) end(tasks.current, true);
}

export function desktopSession() {
  const grant = current();
  return grant ? { id: grant.id, state: grant.lastReady ? "active" : "pending", name: getSettings("assistant").name } : null;
}

/** The route authenticates the owner and Windows signature before calling this. */
export function confirmDesktop(id: string, action: "ready" | "cancel", at: number) {
  const grant = current();
  if (!grant || grant.id !== id) throw stopped();
  if (action === "cancel") {
    end(grant, true);
    return;
  }
  if (at <= grant.lastReady) throw new Refusal("This desktop heartbeat was already received.", 409);
  const pending = !grant.lastReady;
  grant.lastReady = at;
  arm(grant, heartbeatMs);
  if (pending) {
    grant.ready();
    changed();
  }
}
