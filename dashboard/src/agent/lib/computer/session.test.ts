import { createHmac, randomUUID } from "node:crypto";
import { rootCertificates } from "node:tls";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const access = vi.hoisted(() => ({ owner: true }));
vi.mock("../core/owner", () => ({
  ownerOrRefusal: async () => access.owner ? { role: "owner", name: "Owner" } : new Response(null, { status: 403 }),
}));

import { GET, POST } from "@/app/api/agent/computer-use/session/route";
import { closeDb } from "../core/db";
import { subscribe } from "../core/live";
import { changeSettings } from "../core/settings";
import { chosenBrain, modelKey } from "../models/brain";
import { beginGrant, clearGrant, desktopSession, grantSignal, hasGrant, revokeGrant, type GrantScope } from "./session";
import { changeController, listControllers } from "./settings";

const secret = "desktop-session-test-secret";
const origin = "http://127.0.0.1:3001";
const url = origin + "/api/agent/computer-use/session";
const cancel = vi.fn();
const get = () => GET(new Request(url));
const post = (id: string, action = "ready", at = Date.now(), headers: Record<string, string> = {}) => {
  const signature = createHmac("sha256", secret).update(`noca-session-v1:${id}:${action}:${at}`).digest("hex");
  return POST(new Request(url, {
    method: "POST", headers: { origin, "x-switchyard-desktop": signature, ...headers },
    body: JSON.stringify({ id, action, at }),
  }));
};
let scope: GrantScope;
let turn: AbortController;
const begin = () => beginGrant(scope, turn.signal, cancel);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("SWITCHYARD_DB", ":memory:");
  vi.stubEnv("SWITCHYARD_ASSUME_HTTPS", "");
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", secret);
  closeDb();
  access.owner = true;
  cancel.mockReset();
  turn = new AbortController();
  changeSettings("assistant", { on: true, name: "Phil" });
  changeSettings("brain", { id: "chatgpt", model: "Astra" });
  changeController({ action: "connect", controller: "computer", origin: "https://host.docker.internal:18963",
    ca: rootCertificates[0], token: "fixture-credential", name: "Test desktop", consent: true });
  const { revision, permissionRevision } = listControllers()[0];
  scope = { controller: "computer", conversationId: randomUUID(), turnId: randomUUID(),
    revision, permissionRevision, model: modelKey(chosenBrain()!) };
});
afterEach(() => {
  revokeGrant();
  closeDb();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it("only exposes a pending session after an approved start, then requires Windows readiness", async () => {
  expect(await (await get()).json()).toEqual({ session: null });
  expect((await post(randomUUID())).status).toBe(409);
  const event = vi.fn();
  const unsubscribe = subscribe(event);
  const started = begin();
  unsubscribe();
  expect(event).toHaveBeenCalledWith({ type: "settings", area: "computer-use" });
  const { id } = desktopSession()!;
  expect(id.startsWith(scope.revision + ".")).toBe(true);
  expect(await (await get()).json()).toEqual({ session: { id, state: "pending", name: "Phil" } });
  expect(grantSignal(scope)).toBeNull();
  await expect(beginGrant({ ...scope, turnId: "another" }, turn.signal, cancel)).rejects.toThrow(/Another task/);
  expect(await (await post(id)).json()).toEqual({ session: { id, state: "active", name: "Phil" } });
  await started;
  expect(hasGrant(scope)).toBe(true);
  for (const field of Object.keys(scope)) expect(hasGrant({ ...scope, [field]: "someone-else" })).toBe(false);
  const signal = grantSignal(scope)!;
  clearGrant("another");
  expect(signal.aborted).toBe(false);
  clearGrant(scope.turnId);
  expect(signal.aborted).toBe(true);
  expect(cancel).not.toHaveBeenCalled();
  await expect(begin()).rejects.toThrow(/ended/);
  expect((await post(id)).status).toBe(409);
});

it("checks the owner, matching Origin, exact HMAC, timestamp and session before activation", async () => {
  const started = begin();
  const { id } = desktopSession()!;
  access.owner = false;
  expect((await get()).status).toBe(403);
  expect((await post(id)).status).toBe(403);
  access.owner = true;
  for (const headers of [{ origin: "" }, { origin: "https://different.test" },
    { "x-switchyard-desktop": "" }, { "x-switchyard-desktop": "f".repeat(64) }]) {
    expect((await post(id, "ready", Date.now(), headers)).status).toBe(403);
  }
  for (const offset of [-5001, 5001]) expect((await post(id, "ready", Date.now() + offset)).status).toBe(403);
  expect((await post(id, "start")).status).toBe(403);
  expect((await post(randomUUID())).status).toBe(409);
  expect(hasGrant(scope)).toBe(false);
  expect(await (await post(id, "cancel")).json()).toEqual({ session: null });
  await expect(started).rejects.toThrow(/ended/);
  expect(cancel).toHaveBeenCalledTimes(1);
  await expect(begin()).rejects.toThrow(/ended/);
});

it("ends a pending task after twelve seconds without native acknowledgement", async () => {
  const started = begin();
  const { id } = desktopSession()!;
  vi.advanceTimersByTime(12_000);
  await expect(started).rejects.toThrow(/Windows app/);
  expect(cancel).toHaveBeenCalledOnce();
  expect((await post(id)).status).toBe(409);
});

it("renews on new heartbeats only and aborts in-flight input on timeout", async () => {
  const started = begin();
  const { id } = desktopSession()!;
  await post(id);
  await started;
  const signal = grantSignal(scope)!;
  vi.advanceTimersByTime(2000);
  const at = Date.now();
  expect((await post(id)).status).toBe(200);
  vi.advanceTimersByTime(3000);
  expect((await post(id, "ready", at)).status).toBe(409);
  expect((await post(id, "ready", at - 1)).status).toBe(409);
  vi.advanceTimersByTime(4999);
  expect(signal.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  expect(signal.aborted).toBe(true);
  expect(cancel).toHaveBeenCalledOnce();
  expect(desktopSession()).toBeNull();
});

it("does not revive an expired grant if the timer runs late", async () => {
  const started = begin();
  const { id } = desktopSession()!;
  await post(id);
  await started;
  vi.setSystemTime(Date.now() + 9000);
  expect((await post(id)).status).toBe(409);
  expect(cancel).toHaveBeenCalledOnce();
});

it.each(["cancel", "mode", "disconnect", "brain", "abort"])("interrupts an active desktop task on %s", async reason => {
  const started = begin();
  const { id } = desktopSession()!;
  await post(id);
  await started;
  const signal = grantSignal(scope)!;
  if (reason === "cancel") expect(await (await post(id, "cancel")).json()).toEqual({ session: null });
  if (reason === "mode" || reason === "disconnect") changeController({ action: reason, ...listControllers()[0], taskMode: false });
  if (reason === "brain") changeSettings("brain", { id: "chatgpt", model: "different" });
  if (reason === "abort") turn.abort();
  expect(hasGrant(scope)).toBe(false);
  expect(signal.aborted).toBe(true);
  expect(cancel).toHaveBeenCalledTimes(reason === "abort" ? 0 : 1);
  await expect(begin()).rejects.toThrow(/ended/);
  expect((await post(id)).status).toBe(409);
});

it("rejects blank scopes, mismatched credentials, disabled task mode and an already finished turn", async () => {
  for (const field of Object.keys(scope)) {
    await expect(beginGrant({ ...scope, [field]: "" }, turn.signal, cancel)).rejects.toThrow();
  }
  clearGrant(scope.turnId);
  await expect(begin()).rejects.toThrow();
  changeController({ ...listControllers()[0], action: "mode", taskMode: false });
  await expect(beginGrant({ ...scope, turnId: randomUUID() }, turn.signal, cancel)).rejects.toThrow();
  expect(desktopSession()).toBeNull();
});
