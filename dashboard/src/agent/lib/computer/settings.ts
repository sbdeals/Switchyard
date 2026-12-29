import "server-only";
import { randomUUID } from "node:crypto";
import { listApprovals, withdraw } from "../core/approvals";
import { transaction } from "../core/db";
import { publish } from "../core/live";
import { Refusal } from "../core/route";
import { dropSecret, putSecret, takeSecret } from "../core/vault";
import { validateConnection, type NocaConnection, type NocaController } from "./noca";
import { revokeGrant } from "./session";

export type Controller = NocaController;
type DesktopMode = { taskMode?: boolean; permissionRevision?: string };
export type ControllerInfo = { controller: Controller; name: string; revision: string } & DesktopMode;
type Saved = Omit<NocaConnection, "token"> & Omit<ControllerInfo, "controller">;
const controllers = ["computer", "browser", "terminal"] as const;
const key = (id: Controller) => `assistant.noca.${id}`;
const changed = () => new Refusal("Computer access changed. Check the connection in Settings and request the action again.", 409);

// Next builds the settings route and the Agent worker separately. Both must
// be able to interrupt the same requests when an owner disconnects a device.
const shared = globalThis as typeof globalThis & { __switchyardControllers?: Map<string, Set<AbortController>> };
const active = shared.__switchyardControllers ??= new Map<string, Set<AbortController>>();

function read(controller: Controller) {
  const saved = takeSecret(key(controller));
  if (!saved) return null;
  return JSON.parse(saved) as Saved;
}

// Only the Windows desktop endpoint can request a task grant. The native
// client must separately confirm the pairing and show its stop control.
function desktopMode(id: Controller, saved: Saved): DesktopMode {
  if (id !== "computer" || saved.origin.replace(/\/$/, "") !== "https://host.docker.internal:18963") return {};
  // Existing pairings start in task mode. The pairing receipt stays stable.
  return { taskMode: saved.taskMode ?? true, permissionRevision: saved.permissionRevision ?? saved.revision };
}

/** Neither the connection details nor any credential goes to the client. */
export function listControllers(): ControllerInfo[] {
  return controllers.flatMap((controller) => {
    const saved = read(controller);
    return saved ? [{ controller, name: saved.name, revision: saved.revision, ...desktopMode(controller, saved) }] : [];
  });
}

function invalidate(id: Controller, revision: string) {
  for (const call of active.get(revision) ?? []) call.abort();
  active.delete(revision);
  if (id === "computer") revokeGrant();
  for (const card of listApprovals("waiting")) {
    if (card.tool === "computer_use" && card.plan.target?.id === `noca.${id}` && card.actor.conversationId) {
      withdraw(card.actor.conversationId, [card.id]);
    }
  }
}

export function changeController(body: Record<string, unknown>): Controller {
  const id = controllers.find((kind) => kind === body.controller);
  if (!id) throw new Refusal("Choose a desktop, browser or terminal.");
  if (body.action === "disconnect") {
    const revision = transaction(() => {
      const prior = read(id);
      if (!prior || body.revision !== prior.revision) throw changed();
      dropSecret(key(id));
      dropSecret(`${key(id)}.token`);
      return prior.revision;
    });
    invalidate(id, revision);
  } else if (body.action === "mode") {
    const { taskMode } = body;
    if (typeof taskMode !== "boolean") throw new Refusal("Choose when to ask for desktop access.");
    const revision = transaction(() => {
      const saved = read(id);
      if (!saved || body.revision !== saved.revision) throw changed();
      const mode = desktopMode(id, saved);
      if (!mode.permissionRevision || body.permissionRevision !== mode.permissionRevision) throw changed();
      if (taskMode === mode.taskMode) return;
      putSecret(key(id), JSON.stringify({ ...saved, taskMode, permissionRevision: randomUUID() }));
      return saved.revision;
    });
    if (revision) invalidate(id, revision);
  } else {
    if (body.action !== "connect" || body.consent !== true) throw new Refusal("Confirm which computer the assistant may use.");
    const { name, origin, token, ca } = body;
    if (typeof name !== "string" || !/^[\p{L}\p{N} ._()-]{1,60}$/u.test(name.trim()) || !name.trim()) {
      throw new Refusal("Use a short device name with letters, numbers or spaces.");
    }
    if (typeof origin !== "string" || typeof token !== "string" || typeof ca !== "string") {
      throw new Refusal("Enter the HTTPS address, bearer token and CA certificate from the controller.");
    }
    const connection = { origin: origin.trim(), token: token.trim(), ca: ca.trim() };
    validateConnection(connection);
    transaction(() => {
      if (read(id)) throw changed();
      putSecret(key(id), JSON.stringify({ name: name.trim(), revision: randomUUID(), origin: connection.origin, ca: connection.ca }));
      // The existing vault redacts individual secret values from outgoing text.
      putSecret(`${key(id)}.token`, connection.token);
    });
  }
  publish({ type: "settings", area: "computer-use" });
  return id;
}

export async function withController<T>(
  controller: Controller, revision: string,
  run: (connection: NocaConnection, signal: AbortSignal) => Promise<T>,
  permissionRevision?: string,
): Promise<T> {
  const checked = () => {
    const saved = read(controller);
    if (!saved || saved.revision !== revision || desktopMode(controller, saved).permissionRevision !== permissionRevision) throw changed();
    return saved;
  };
  // Read both rows together so another worker replacing a connection can
  // never send the new token to a previously approved endpoint.
  const connection = transaction(() => {
    const saved = checked();
    const token = takeSecret(`${key(controller)}.token`);
    if (!token) throw changed();
    return { origin: saved.origin, ca: saved.ca, token };
  });
  const call = new AbortController();
  const calls = active.get(revision) ?? new Set<AbortController>();
  active.set(revision, calls);
  calls.add(call);
  try {
    const result = await run(connection, call.signal);
    if (call.signal.aborted) throw changed();
    checked();
    return result;
  } finally {
    calls.delete(call);
    if (!calls.size) active.delete(revision);
  }
}
