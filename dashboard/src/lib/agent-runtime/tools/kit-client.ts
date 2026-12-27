import "server-only";
import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";
import { CONTEXT_ID } from "../../context-graph/project";
import { isValidDomainHost } from "../../domain-status";
import { validateDriverEndpoint } from "../driver-http";
import { AgentError } from "../errors";
import type { ToolContext } from "./contract";

const names = { home: "Home Assistant", films: "Jellyfin", papers: "Paperless" };
type Kit = keyof typeof names;
type Method = "GET" | "POST" | "PATCH";
type Options = { query?: Record<string, string>; json?: object; form?: FormData; asFamily?: boolean };
type Request = <T>(method: Method, path: string, options?: Options) => Promise<T>;

export interface KitClient {
  /** Bind approvals to this exact instance and credential, without exposing either. */
  readonly stamp: string;
  readonly entities: readonly string[];
  readonly rooms: Readonly<Record<string, string>>;
  readonly ids: Readonly<{ amount?: number; due?: number; toPay?: number }>;
  readonly currency?: string;
  readonly timezone?: string;
  readonly userId?: string;
  readonly hasFamily: boolean;
  request: Request;
  asOwner: <T>(work: (request: Request) => Promise<T>) => Promise<T>;
}

/** No URL, server response, auth header or exception cause crosses the boundary. */
export class KitError extends AgentError {
  constructor(readonly httpStatus: number, message: string) {
    super(httpStatus === 400 || httpStatus === 403 || httpStatus === 404 ? httpStatus : 409, message);
  }
}

const credential = z.string().min(1).max(8192).regex(/^[A-Za-z0-9+/._~=-]+$/);
const entity = z.string().max(255).regex(/^[a-z0-9_]+\.[a-z0-9_]+$/);
const id = z.int().positive().optional();
const text = z.string().min(1).max(128).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const base = { url: z.string().min(1).max(1024), token: credential, allowHttp: z.boolean().optional() };
const projects = z.array(z.strictObject({
  projectId: z.string().regex(CONTEXT_ID),
  organizationId: z.string().regex(CONTEXT_ID).optional(),
  home: z.strictObject({
    ...base,
    entities: z.array(entity).min(1).refine(list => new Set(list).size === list.length),
    rooms: z.record(entity, text).optional(),
  }).optional(),
  papers: z.strictObject({
    ...base,
    ids: z.strictObject({ amount: id, due: id, toPay: id }).optional(),
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
    timezone: text.optional(),
  }).optional(),
  films: z.strictObject({
    ...base,
    userId: z.string().regex(CONTEXT_ID).optional(),
    familyToken: credential.optional(),
    ownerUsername: text.optional(),
    ownerPassword: z.string().min(1).max(4096).optional(),
  }).optional(),
}));

// Operators can specify an HTTPS reverse proxy prefix. Cleartext requires
// explicit opt-in and the same literal private addresses as local inference.
function endpoint({ url, allowHttp }: { url: string; allowHttp?: boolean }): string {
  const parts = /^(https?:\/\/(?:[\w.-]+|\[[\da-f:]+\])(?::[1-9]\d{0,4})?)((?:\/[\w~-][\w.~-]*)*)\/?$/i.exec(url);
  if (!parts || parts[0] !== url) throw new Error();
  const host = new URL(parts[1]);
  if (!isValidDomainHost(host.hostname.replace(/^\[|\]$/g, ""))) throw new Error();
  if (host.protocol === "https:") return host.origin + parts[2];
  if (!allowHttp) throw new Error();
  return validateDriverEndpoint(parts[1]).origin + parts[2];
}

function configuration(ctx: ToolContext, kit: Kit) {
  if (ctx.snapshot.scope.projectId !== ctx.projectId || ctx.snapshot.scope.environmentId !== ctx.environmentId) {
    throw new KitError(403, "Kit access denied.");
  }
  try {
    const all = projects.parse(JSON.parse(process.env.SWITCHYARD_AGENT_KITS ?? "[]"));
    const matches = all.filter(p => p.projectId === ctx.projectId && p.organizationId === ctx.organizationId);
    if (matches.length !== 1 || !matches[0][kit]) throw new Error();
    const project = matches[0];
    const config = project[kit]!;
    const home = kit === "home" ? project.home : undefined;
    const films = kit === "films" ? project.films : undefined;
    const papers = kit === "papers" ? project.papers : undefined;
    if (papers?.timezone) new Intl.DateTimeFormat("en", { timeZone: papers.timezone });
    const stamp = createHmac("sha256", config.token)
      .update(JSON.stringify([ctx.organizationId, ctx.projectId, kit, config])).digest("hex");
    return { origin: endpoint(config), token: config.token, stamp, home, papers, films };
  } catch {
    throw new KitError(409, `${names[kit]} is not configured for this project. Check SWITCHYARD_AGENT_KITS on the server.`);
  }
}

const MAX_BYTES = 16 * 1024 * 1024;
async function read(response: Response, signal: AbortSignal, secrets: string[]): Promise<unknown> {
  if (!response.body) {
    signal.throwIfAborted();
    return undefined;
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: string[] = [];
  let bytes = 0;
  try {
    signal.throwIfAborted();
    if (Number(response.headers.get("content-length")) > MAX_BYTES) throw new Error();
    for (;;) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) throw new Error();
      chunks.push(decoder.decode(value, { stream: true }));
    }
    if (!bytes) return undefined;
    chunks.push(decoder.decode());
    // Check decoded strings, including escaped characters. Refuse a credential
    // echo instead of silently changing a device ID or document field.
    return JSON.parse(chunks.join(""), (key, value: unknown) => {
      if (secrets.some(secret => key.includes(secret) || (typeof value === "string" && value.includes(secret)))) throw new Error();
      return value;
    });
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

function denied(): never {
  throw new KitError(403, "This request is outside the configured kit.");
}

function checkHome(method: Method, path: string, body: object | undefined, allowed: readonly string[]) {
  const states = "/api/states/";
  if (method === "GET" && path.startsWith(states) && allowed.includes(path.slice(states.length))) return;
  const service = /^\/api\/services\/(\w+)\/\w+$/.exec(path);
  if (method !== "POST" || !service || !body || !("entity_id" in body)
    || "area_id" in body || "device_id" in body || "floor_id" in body || "label_id" in body) denied();
  const ids = Array.isArray(body.entity_id) ? body.entity_id : [body.entity_id];
  if (!ids.length || !ids.every(id => typeof id === "string" && allowed.includes(id) && id.startsWith(service[1] + "."))) denied();
}

// Restrict each credential to the API surface used by its handlers. In
// particular, redirects and provider-supplied pagination URLs are never inputs.
function checkPapers(method: Method, path: string) {
  if (method === "GET" && /^\/api\/(documents(\/[1-9]\d*)?|correspondents|document_types|tasks)\/$/.test(path)) return;
  if (method === "POST" && /^\/api\/(documents\/post_document|correspondents|document_types)\/$/.test(path)) return;
  if (method === "PATCH" && /^\/api\/documents\/[1-9]\d*\/$/.test(path)) return;
  denied();
}

function checkFilms(method: Method, path: string, asFamily?: boolean) {
  if (method === "GET" && (path === "/Items" || path === "/Shows/NextUp")) return;
  if (asFamily) denied();
  if (method === "GET" && (path === "/Sessions" || /^\/Shows\/[\w-]+\/Episodes$/.test(path))) return;
  if (method === "POST" && /^\/Sessions\/[\w-]+\/Playing(\/(Pause|Unpause|Stop))?$/.test(path)) return;
  denied();
}

const jellyfin = (device: string, token?: string) =>
  `MediaBrowser Client="Switchyard", Device="Switchyard ${device}", DeviceId="switchyard-${device}", Version="1"`
    + (token ? `, Token="${token}"` : "");

/** Only the operator can pick a server and credentials. Callers supply fixed
 * resource paths, encoded query values and, for writes, a JSON or form body. */
export function kitClient(ctx: ToolContext, kit: Kit): KitClient {
  const { origin, token, stamp, home, papers, films } = configuration(ctx, kit);
  const entities = Object.freeze(home?.entities ?? []);
  const secrets = [token, films?.familyToken, films?.ownerPassword].filter((s): s is string => !!s);

  async function send<T>(
    method: Method, path: string, options: Options, authorization: string,
    ownerToken?: string, logout = false,
  ): Promise<T> {
    // Never resolve an input as a URL. Only plain resource segments are allowed.
    const [resource] = path.split("?", 1);
    if (!/^(?:\/[\w~-][\w.~-]*)+\/?$/.test(resource) || /[\s#\\]/.test(path)
      || (options.form && options.json)) denied();
    if (home) checkHome(method, resource, options.json, entities);
    if (papers) checkPapers(method, resource);
    const signal = logout ? AbortSignal.timeout(5_000)
      : AbortSignal.any([ctx.signal, AbortSignal.timeout(options.form ? 120_000 : 30_000)]);
    try {
      signal.throwIfAborted();
      const url = new URL(origin + path);
      for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, value);
      const response = await fetch(url, {
        method, signal, redirect: "error", credentials: "omit", cache: "no-store",
        headers: {
          Authorization: authorization,
          Accept: papers ? "application/json; version=10" : "application/json",
          ...(options.json ? { "Content-Type": "application/json" } : {}),
        },
        body: options.form ?? (options.json ? JSON.stringify(options.json) : undefined),
      });
      if (!response.ok || response.redirected) {
        void response.body?.cancel().catch(() => {});
        throw new KitError(response.status, `${names[kit]} refused the request (HTTP ${response.status}).`);
      }
      return await read(response, signal, ownerToken ? [...secrets, ownerToken] : secrets) as T;
    } catch (error) {
      if (error instanceof KitError) throw error;
      if (signal.aborted) throw new KitError(0, `${names[kit]} request cancelled or timed out.`);
      throw new KitError(0, `Could not confirm the response from ${names[kit]}.`);
    }
  }

  return {
    stamp, entities, rooms: home?.rooms ?? {}, ids: papers?.ids ?? {},
    currency: papers?.currency, timezone: papers?.timezone, userId: films?.userId, hasFamily: !!films?.familyToken,
    async request<T>(method: Method, path: string, options: Options = {}): Promise<T> {
      if (films) checkFilms(method, path.split("?", 1)[0], options.asFamily);
      if (options.asFamily) {
        if (!films?.familyToken) denied();
        return send<T>(method, path, options, jellyfin("family", films.familyToken));
      }
      const auth = films ? jellyfin("assistant", token) : `${home ? "Bearer" : "Token"} ${token}`;
      return send<T>(method, path, options, auth);
    },
    async asOwner(work) {
      if (!films?.ownerPassword) throw new KitError(409, "Jellyfin Quick Connect is not configured for this project.");
      // Unique temporary device so signing out cannot end another user's session.
      const device = "owner-" + randomUUID();
      const login = await send<{ AccessToken?: unknown }>("POST", "/Users/AuthenticateByName", {
        json: { Username: films.ownerUsername ?? "owner", Pw: films.ownerPassword },
      }, jellyfin(device));
      const session = credential.safeParse(login?.AccessToken);
      if (!session.success) throw new KitError(0, "Jellyfin did not return a valid session.");
      const auth = jellyfin(device, session.data);
      let active = true;
      try {
        return await work(async <T>(method: Method, path: string, options: Options = {}) => {
          if (!active) denied();
          const [resource] = path.split("?", 1);
          if (!(method === "GET" && resource === "/Users") &&
              !(method === "POST" && resource === "/QuickConnect/Authorize")) denied();
          return send<T>(method, path, options, auth, session.data);
        });
      } finally {
        active = false;
        // Still revoke the temporary session when the caller pressed Stop.
        await send("POST", "/Sessions/Logout", {}, auth, session.data, true).catch(() => {});
      }
    },
  };
}
