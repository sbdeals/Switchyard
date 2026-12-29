import "server-only";
import { randomUUID } from "node:crypto";
import { transaction } from "../core/db";
import { publish } from "../core/live";
import { Refusal } from "../core/route";
import { dropSecret, putSecret, takeSecret } from "../core/vault";
import { validateConnection, type NocaConnection, type NocaController } from "./noca";

export type Controller = NocaController;
export type ControllerInfo = { controller: Controller; name: string; revision: string };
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
  return JSON.parse(saved) as Omit<NocaConnection, "token"> & { name: string; revision: string };
}

/** Only the display name, capability and opaque approval binding can leave the server. */
export function listControllers(): ControllerInfo[] {
  return controllers.flatMap((controller) => {
    const saved = read(controller);
    return saved ? [{ controller, name: saved.name, revision: saved.revision }] : [];
  });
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
    for (const call of active.get(revision) ?? []) call.abort();
    active.delete(revision);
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
): Promise<T> {
  // Read both rows together so another worker replacing a connection can
  // never send the new token to a previously approved endpoint.
  const connection = transaction(() => {
    const saved = read(controller);
    if (!saved || saved.revision !== revision) throw changed();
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
    if (call.signal.aborted || read(controller)?.revision !== revision) throw changed();
    return result;
  } finally {
    calls.delete(call);
    if (!calls.size) active.delete(revision);
  }
}
