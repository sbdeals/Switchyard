/**
 * How the tools call an app of a kit. One that runs here is called the way its
 * visitors do it, through the router: that way is open whatever walls there are
 * between the apps. One that is somewhere else is called directly.
 */
import "server-only";
import { randomBytes } from "node:crypto";
import { request as httpRequest, type ClientRequest, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Duplex } from "node:stream";
import { appUrl } from "../app-url";
import { Refusal } from "../core/route";
import { domainsOf, systemWorkspace } from "../gateway/workspace";
import { certificateError } from "../tls-diagnostics";
import { KITS, PARTS, type PartId } from "./catalogue";
import { changePart, partState, readSecret } from "./state";

export interface Spot {
  /** "Jellyfin", for the sentence when it doesn't answer. */
  name: string;
  address: string;
  /** It runs here, behind the router. */
  router: boolean;
}

/** What an app says is only known when it is there. */
export type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface Answer { status: number; data: Json }

const MB = 1024 * 1024;
const MOST_BYTES = 64 * MB;
/** Where the router is: in Switchyard's own network, or beside a dashboard that runs from source. */
const ROUTERS = ["dokploy-traefik", "switchyard-traefik", "127.0.0.1"];
/** The page check keeps the one that answered. */
const g = globalThis as unknown as { __switchyardRouter?: { host: string; at: number } };
const NOBODY = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH"]);
const codeOf = (error: unknown) => (error as { code?: string } | null)?.code ?? "";

/** Makes the request, with the next router if one isn't there. `answerTo` settles when the answer is there. */
async function reach<T>({ name, address, router }: Spot, options: RequestOptions, answerTo: (request: ClientRequest) => Promise<T>): Promise<T> {
  const { protocol, hostname, host, port } = new URL(address);
  const https = protocol === "https:";
  const usual = https ? 443 : 80;
  const known = g.__switchyardRouter?.host;
  const doors = !router ? [hostname] : known ? [known, ...ROUTERS.filter((one) => one !== known)] : ROUTERS;
  let failure: unknown;
  for (const door of doors) {
    try {
      return await answerTo((https ? httpsRequest : httpRequest)({
        ...options, hostname: door, port: router ? usual : port || usual, agent: false, headers: { ...options.headers, Host: host },
        // Authenticate the app's host even when the TCP connection goes to a local router.
        ...(https && { rejectUnauthorized: true, ...(router && { servername: hostname }) }),
      }));
    } catch (error) {
      if (certificateError(error)) throw new Refusal(`Switchyard couldn't verify the certificate for ${name}. Check its address and certificate.`, 502);
      failure ??= error;
      if (!NOBODY.has(codeOf(error))) break;
    }
  }
  if (failure instanceof Refusal) throw failure;
  options.signal?.throwIfAborted();
  console.warn(`[kits] ${name}:`, codeOf(failure) || (failure instanceof Error ? failure.message : failure));
  throw silent(name);
}

/** `silent`: nobody behind the address right now. `unknown`: the router doesn't even know it. `key`: it is there, and doesn't accept ours. */
class Trouble extends Refusal {
  constructor(message: string, readonly kind: "silent" | "unknown" | "key") { super(message, 502); }
}
const isAbout = (error: unknown, kind: Trouble["kind"]) => (error as Partial<Trouble> | null)?.kind === kind;
export const isSilent = (error: unknown): boolean => isAbout(error, "silent") || isAbout(error, "unknown");
const silent = (name: string, unknown = false) => new Trouble(`${name} doesn't answer right now. It may be starting, switched off or out of reach.`, unknown ? "unknown" : "silent");
export const refused = (name: string) => new Trouble(`${name} doesn't accept the assistant's key anymore. The owner can mend that under Kits.`, "key");

export interface CallOptions {
  headers?: Record<string, string>;
  json?: unknown;
  /** One file, as a form would send it. */
  file?: { field: string; name: string; bytes: Buffer };
  signal?: AbortSignal;
  seconds?: number;
}

function bodyFor({ json, file }: CallOptions): { type?: string; body?: Buffer } {
  if (json !== undefined) return { type: "application/json", body: Buffer.from(JSON.stringify(json)) };
  if (!file) return {};
  const edge = `----switchyard${randomBytes(12).toString("hex")}`;
  const name = file.name.replace(/["\\\r\n]/g, "_");
  return {
    type: `multipart/form-data; boundary=${edge}`,
    body: Buffer.concat([
      Buffer.from(`--${edge}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      file.bytes, Buffer.from(`\r\n--${edge}--\r\n`),
    ]),
  };
}

/** One call. Whoever calls decides about the status, except when it is the router that answers. */
export async function call(spot: Spot, method: string, path: string, options: CallOptions = {}): Promise<Answer> {
  const { type, body } = bodyFor(options);
  const limit = AbortSignal.timeout((options.seconds ?? 20) * 1000);
  const headers = { Accept: "application/json", ...options.headers, ...(type ? { "Content-Type": type, "Content-Length": String(body!.length) } : method === "GET" ? {} : { "Content-Length": "0" }) };
  const signal = options.signal ? AbortSignal.any([options.signal, limit]) : limit;
  const { status, kind, text } = await reach(spot, { method, path, headers, signal }, (request) => new Promise<{ status: number; kind: string; text: string }>((resolve, reject) => {
    request.on("error", reject);
    request.on("response", (response) => {
      const parts: Buffer[] = [];
      let size = 0;
      response.on("data", (part: Buffer) => { parts.push(part); if ((size += part.length) > MOST_BYTES) response.destroy(new Error("the answer is too long")); });
      response.on("error", reject);
      response.on("end", () => resolve({ status: response.statusCode ?? 0, kind: response.headers["content-type"] ?? "", text: Buffer.concat(parts).toString("utf8") }));
    });
    request.end(body);
  })).catch((error) => { if (limit.aborted && !options.signal?.aborted) throw silent(spot.name); throw error; });
  // The router's own words for an address that it doesn't know, and for one where nobody answers it.
  if (status === 404 && /^text\/plain/.test(kind) && text.trim() === "404 page not found") throw silent(spot.name, true);
  if (status === 502 || status === 503 || status === 504) throw silent(spot.name);
  try { return { status, data: JSON.parse(text) as Json }; } catch { return { status, data: text }; }
}

/** What the tools need to call a part: where it is, and the key that belongs to them. */
export interface Door { spot: Spot; key: string; ids: Record<string, string | number> }

/** Does something with a part that is set up. */
export async function through<T>(part: PartId, work: (door: Door) => Promise<T>): Promise<T> {
  const { app, kit } = PARTS[part];
  const state = partState(part);
  const key = readSecret(part, "key");
  if (state?.state !== "ready" || !key) throw new Refusal(`${app} isn't set up. The owner finds it under Kits, in the kit “${KITS[kit].name}”.`);
  const at = async (address: string, router: boolean) => {
    try {
      const done = await work({ spot: { name: app, address, router }, key, ids: state.ids });
      if (state.refused) changePart(part, { refused: undefined });
      return done;
    } catch (error) {
      if (isAbout(error, "key")) changePart(part, { refused: true });
      throw error;
    }
  };
  if (state.where === "elsewhere") return at(state.call, false);
  try {
    return await at(appUrl(state.domain), true);
  } catch (error) {
    if (!isAbout(error, "unknown")) throw error;
    // The owner may have given it another address since then.
    const service = (await systemWorkspace({ maxAgeMs: 0 })).services.find(({ id }) => id === state.composeId);
    const now = service && domainsOf(service)[0];
    if (!now || now.host === state.domain.host) throw error;
    const domain = { ...state.domain, host: now.host, https: now.https };
    changePart(part, { domain });
    return at(appUrl(domain), true);
  }
}

/** Whether one that is somewhere else is there right now. Asks for something that everybody may see. */
export const answersAt = (part: PartId, address: string): Promise<boolean> =>
  call({ name: PARTS[part].app, address, router: false }, "GET", part === "lights" ? "/manifest.json" : "/System/Info/Public", { seconds: 4 }).then(({ status }) => status === 200, () => false);

const TEXT = 1;
const CLOSE = 8;
const PING = 9;
const PONG = 10;
const LINE_MS = 15_000;

/**
 * Home Assistant's line for questions that have no address of their own. Node's
 * WebSocket can't be sent through the router, so this is one of our own that
 * can do just that: ask, and get the answer to it.
 */
export class Line {
  #last = 0;
  #rest: Buffer = Buffer.alloc(0);
  #parts: Buffer[] = [];
  readonly #waiting = new Map<number, { resolve(value: Json): void; reject(error: Error): void }>();
  #greeted!: { resolve(line: Line): void; reject(error: Error): void };

  private constructor(private readonly socket: Duplex, private readonly spot: Spot, private readonly key: string) {}

  static async open(spot: Spot, key: string, signal?: AbortSignal): Promise<Line> {
    const headers = { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": randomBytes(16).toString("base64") };
    const limit = AbortSignal.timeout(LINE_MS);
    const { socket, head } = await reach(spot, { method: "GET", path: "/api/websocket", headers, signal: signal ? AbortSignal.any([signal, limit]) : limit }, (request) => new Promise<{ socket: Duplex; head: Buffer }>((resolve, reject) => {
      request.on("error", reject);
      request.on("response", (response) => { response.destroy(); reject(silent(spot.name, response.statusCode === 404)); });
      request.on("upgrade", (_response, socket, head) => resolve({ socket, head }));
      request.end();
    }));
    const line = new Line(socket, spot, key);
    const timer = setTimeout(() => socket.destroy(), LINE_MS);
    const ready = new Promise<Line>((resolve, reject) => { line.#greeted = { resolve, reject }; });
    socket.on("data", (part: Buffer) => line.#read(part));
    socket.on("error", () => {});
    socket.on("close", () => {
      line.#greeted.reject(silent(spot.name));
      for (const one of line.#waiting.values()) one.reject(silent(spot.name));
    });
    if (head.length) line.#read(head);
    return ready.finally(() => clearTimeout(timer));
  }

  ask(type: string, more: Record<string, unknown> = {}): Promise<Json> {
    const id = ++this.#last;
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject });
      this.#send(TEXT, Buffer.from(JSON.stringify({ id, type, ...more })));
    });
  }

  close(): void {
    this.#send(CLOSE, Buffer.alloc(0));
    this.socket.end();
  }

  #send(kind: number, data: Buffer): void {
    const mask = randomBytes(4);
    const head = data.length < 126 ? Buffer.from([0x80 | kind, 0x80 | data.length]) : Buffer.from([0x80 | kind, 0x80 | 126, data.length >> 8, data.length & 255]);
    if (data.length > 65_535) throw new Error("This question is too long.");
    if (!this.socket.destroyed) this.socket.write(Buffer.concat([head, mask, data.map((byte, i) => byte ^ mask[i % 4])]));
  }

  #read(part: Buffer): void {
    this.#rest = Buffer.concat([this.#rest, part]);
    for (;;) {
      const rest = this.#rest;
      if (rest.length < 2) return;
      const short = rest[1] & 127;
      const at = short === 126 ? 4 : short === 127 ? 10 : 2;
      if (rest.length < at) return;
      const length = short === 126 ? rest.readUInt16BE(2) : short === 127 ? Number(rest.readBigUInt64BE(2)) : short;
      if (length > MOST_BYTES) { this.socket.destroy(); return; }
      if (rest.length < at + length) return;
      const [first] = rest;
      const data = rest.subarray(at, at + length);
      this.#rest = rest.subarray(at + length);
      const kind = first & 15;
      if (kind === PING) this.#send(PONG, Buffer.from(data));
      else if (kind === CLOSE) this.socket.end();
      else if (kind !== PONG) {
        this.#parts.push(data);
        if (first & 0x80) this.#hear(JSON.parse(Buffer.concat(this.#parts.splice(0)).toString("utf8")) as Json);
      }
    }
  }

  #hear(said: Json): void {
    if (said.type === "auth_required") this.#send(TEXT, Buffer.from(JSON.stringify({ type: "auth", access_token: this.key })));
    else if (said.type === "auth_ok") this.#greeted.resolve(this);
    else if (said.type === "auth_invalid") this.#greeted.reject(refused(this.spot.name));
    else if (said.type === "result") {
      const one = this.#waiting.get(said.id);
      this.#waiting.delete(said.id);
      if (said.success) one?.resolve(said.result);
      else one?.reject(new Error(`${said.error?.code}: ${said.error?.message}`));
    }
  }
}
