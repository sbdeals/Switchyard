import "server-only";
import { z } from "zod";
import { transaction } from "../core/db";
import { newId } from "../core/ids";
import { Refusal } from "../core/route";
import { changeSettings, getSettings } from "../core/settings";
import { dropSecret, putSecret, takeSecret } from "../core/vault";
import { COMPUTER } from "../models/machine";
import { open, textOf } from "../models/web";
import type { Peer } from "./types";

type Link = Pick<Peer, "id" | "name" | "paused"> & { port: number };
const LINKS = "peers.links";
const tokenKey = (id: string) => `peers.token.${id}`;
const links = (): Link[] => JSON.parse(takeSecret(LINKS) ?? "[]");
const save = (next: Link[]) => next.length ? putSecret(LINKS, JSON.stringify(next)) : dropSecret(LINKS);
const name = z.string().trim().min(1).max(80).regex(/^[^\p{Cc}]+$/u);
const paired = z.object({ name, token: z.string().regex(/^[\w-]{43}$/) });
const capacity = z.object({
  name, cpus: z.int().min(1).max(65535), memoryBytes: z.int().positive(), freeBytes: z.int().nonnegative(),
  diskFreeBytes: z.int().nonnegative(), slots: z.int().min(1).max(32), busy: z.int().nonnegative(),
  modelListening: z.boolean().optional(),
  model: z.string().max(160).regex(/^[\w][\w.-]*(?:\/[\w][\w.-]*)?(?::[\w.-]+)?$/).refine(value => !value.includes("..")).nullable(),
}).refine(s => s.busy <= s.slots && s.freeBytes <= s.memoryBytes);

// The CLI supplies this host fact only in Docker Desktop. The invite can
// select a high loopback port, never a network address or a URL.
const origin = (port: number) => `http://${Number(process.env.SWITCHYARD_COMPUTER_MEMORY) > 0 ? COMPUTER : "127.0.0.1"}:${port}`;
const headers = (token: string) => ({ authorization: `Bearer ${token}` });
const unavailable = () => new Refusal("This computer isn't available. Check the worker and its connection.", 503);

/** open never follows redirects. Keep untrusted diagnostics and parse errors out of logs and responses. */
async function call(port: number, path: "/pair" | "/status" | "/sort" | "/revoke", token?: string, body?: object): Promise<unknown> {
  try {
    const response = await open(origin(port) + path, {
      headers: token ? headers(token) : {}, body, timeoutMs: path === "/status" ? 2500 : 5000,
    });
    if (response.statusCode !== 200) {
      response.destroy();
      throw unavailable();
    }
    return JSON.parse(await textOf(response, path === "/sort" ? 650_000 : 4096));
  } catch {
    if (path === "/pair") throw new Refusal("Couldn't link the computer. Check the connection and use a fresh pairing code.", 409);
    throw unavailable();
  }
}

function find(id: unknown, saved = links()): Link {
  const link = saved.find(one => one.id === id);
  if (!link) throw new Refusal("This computer is no longer linked.", 404);
  return link;
}

function active(id: string) {
  const link = find(id);
  if (link.paused) throw new Refusal("Sharing is paused on this computer.", 409);
  const token = takeSecret(tokenKey(id));
  if (!token) throw unavailable();
  return { ...link, token };
}

async function status(id: string) {
  const { port, token, name } = active(id);
  const result = capacity.safeParse(await call(port, "/status", token));
  if (!result.success || result.data.name !== name || result.data.model?.includes(token)) throw unavailable();
  return result.data;
}

export async function peers(): Promise<Peer[]> {
  const enabled = links().filter(link => !link.paused);
  const readings = new Map(await Promise.all(enabled.map(async ({ id }) =>
    [id, await status(id).catch(() => null)] as const)));
  // The owner may have paused or unlinked a computer during a slow probe.
  return links().map(({ id, name, paused }) => {
    const live = !paused && readings.get(id);
    if (live) return { id, paused, online: true, ...live };
    return { id, name, paused, online: false, cpus: 0, memoryBytes: 0, freeBytes: 0, diskFreeBytes: null, slots: 0, busy: 0, model: null };
  });
}

/** Server use only. Recheck permission after waiting for the worker. */
export async function peerUpstream(id: string) {
  const { model, name, modelListening } = await status(id);
  const { port, token } = active(id);
  if (model && modelListening === false) throw new Refusal("The computer is online. Start its model server or wait for it to finish loading.", 503);
  return { url: origin(port) + "/v1", headers: headers(token), model, name };
}

export async function sortOn(id: string, values: number[]): Promise<unknown> {
  const { port, token } = active(id);
  return call(port, "/sort", token, { values });
}

async function revoke(port: number, token: string | null): Promise<boolean> {
  if (!token) return false;
  const reply = await call(port, "/revoke", token, {}).catch(() => null);
  return z.object({ revoked: z.literal(true) }).safeParse(reply).success;
}

function checkPort(port: number) {
  const saved = links();
  if (saved.some(link => link.port === port)) throw new Refusal("This port is already linked. Use another port or unlink the old computer first.", 409);
  if (saved.length >= 16) throw new Refusal("Unlink a computer before adding another. You can link up to 16.");
  return saved;
}

async function pair(invite: unknown): Promise<Link> {
  const match = typeof invite === "string" && /^(\d{5})\.([\w-]{32})$/.exec(invite.trim());
  if (!match || Number(match[1]) < 49152 || Number(match[1]) > 65535) throw new Refusal("Paste the pairing code including the port number and dot.");
  const port = Number(match[1]);
  const code = match[2];
  checkPort(port);
  const reply = paired.safeParse(await call(port, "/pair", undefined, { code }));
  if (!reply.success || reply.data.name.includes(code) || reply.data.name.includes(reply.data.token)) throw unavailable();
  const { name, token } = reply.data;
  const link = { id: newId("peer"), name, port, paused: false };
  try {
    transaction(() => {
      // Another request may have paired while this one waited. Keep the
      // individual token in the vault's list of values to redact.
      save([...checkPort(port), link]);
      putSecret(tokenKey(link.id), token);
    });
  } catch (error) {
    await revoke(port, token);
    throw error;
  }
  return link;
}

export async function changePeer({ action, id, invite }: Record<string, unknown>) {
  if (action === "link") return { link: await pair(invite), title: "Linked computer" };
  if (action !== "pause" && action !== "resume" && action !== "unlink") throw new Refusal("Choose a computer action.");
  const { link, token } = transaction(() => {
    const saved = links();
    const link = find(id, saved);
    if (action !== "unlink") {
      link.paused = action === "pause";
      save(saved);
      return { link, token: null };
    }
    // Block new work immediately, even when the far end cannot be reached.
    const key = tokenKey(link.id);
    const token = takeSecret(key);
    save(saved.filter(one => one !== link));
    dropSecret(key);
    const brain = getSettings("brain");
    if (brain.choices.peer?.peerId === link.id) {
      const choices = { ...brain.choices };
      delete choices.peer;
      changeSettings("brain", {
        choices,
        ...(brain.id === "peer" ? { id: null, model: null } : {}),
        ...(brain.privatePeer === link.id ? { privatePeer: null } : {}),
      });
    }
    return { link, token };
  });
  const warning = action === "unlink" && !(await revoke(link.port, token))
    ? "Unlinked here. Stop the worker on the other computer to invalidate its key." : undefined;
  return { link, title: { pause: "Paused sharing", resume: "Resumed sharing", unlink: "Unlinked computer" }[action], warning };
}
