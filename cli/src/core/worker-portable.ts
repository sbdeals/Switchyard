import http from "node:http";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

import type { Lease, RelayReply, RelayRequest } from "../../../dashboard/src/lib/devices/types.js";
import { withAppSandbox, type Engine } from "./worker-apps.js";
import { decodeBody, restoreData, snapshotData } from "./worker-archive.js";

type Fence = Pick<Lease, "jobId" | "leaseId">;
type Exchange =
  | { action: "restore" }
  | { action: "next"; revision: number }
  | { action: "commit"; revision: number; archive?: string; requestId?: string; reply?: RelayReply; drain?: true };
export type Relay = (body: Fence & Exchange, signal: AbortSignal) => Promise<unknown>;

const MiB = 1024 * 1024;
const revision = z.number().int().safe().nonnegative();
const restore = z.object({ revision, archive: z.string().optional() }).strict();
const commit = z.object({ revision }).strict();
const field = z.string().max(1024).regex(/^[ -~]*$/);
const request = z.object({
  id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
  method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]),
  path: z.string().max(2048).regex(/^\/(?!\/)[!-~]*$/).refine(path => !/[\\#]/.test(path)),
  headers: z.record(z.enum(["accept", "content-type", "range", "if-none-match"]), field),
  body: z.string(),
}).strict();
const next = z.object({ drain: z.literal(true).optional(), request: request.optional() }).strict()
  .refine(value => !value.drain || !value.request);

// No listener, forwarding addresses, cookies or credentials. The only possible
// transport is an exec'd nc to loopback inside this lease's private namespace.
async function exchange(connect: () => Duplex, input: Omit<RelayRequest, "id">, signal: AbortSignal): Promise<RelayReply> {
  signal.throwIfAborted();
  const body = decodeBody(input.body, MiB);
  const headers = { ...input.headers, Host: "localhost", Connection: "close", "Accept-Encoding": "identity",
    "Content-Length": body.length };
  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const outgoing = http.request({
      createConnection: connect, method: input.method, path: input.path, headers, signal,
    }, resolve);
    outgoing.once("upgrade", (_response, socket) => {
      socket.destroy();
      reject(new Error("Protocol upgrade refused."));
    });
    outgoing.once("error", reject);
    outgoing.end(body);
  });
  try {
    const status = response.statusCode ?? 0;
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of response) {
      length += chunk.length;
      if (length > 4 * MiB) throw new Error("App response too large.");
      chunks.push(chunk);
    }
    if (!response.complete) throw new Error("Incomplete app response.");
    if (status < 200 || status > 599 || (status >= 300 && status < 400 && status !== 304) ||
        (response.headers["content-encoding"] ?? "identity") !== "identity") {
      return { status: 502, headers: {}, body: "" };
    }
    const allowed: Record<string, string> = {};
    for (const key of ["content-type", "content-range", "etag"]) {
      const value = response.headers[key];
      if (typeof value === "string" && field.safeParse(value).success) allowed[key] = value;
    }
    return { status, headers: allowed, body: Buffer.concat(chunks, length).toString("base64") };
  } finally {
    response.destroy();
  }
}

async function waitForApp(connect: () => Duplex, signal: AbortSignal) {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (attempt) await delay(750, undefined, { signal });
    const health = await exchange(connect, { method: "GET", path: "/", headers: {}, body: "" },
      AbortSignal.any([signal, AbortSignal.timeout(3000)])).catch(() => undefined);
    if (health && health.status >= 200 && health.status < 300) return;
  }
  throw new Error("Application is unhealthy.");
}

/** One serial loop per lease, independent of heartbeats. A response (even a
 * GET) and its corresponding filesystem snapshot are committed together. On
 * an uncertain outcome we abandon this copy without replaying the request. */
export async function hostPortable(engine: Engine, app: Extract<Lease["task"], { kind: "app" }>, signal: AbortSignal,
  fence: Fence, send: Relay, onReady: (drain: () => Promise<void>) => void) {
  await withAppSandbox(engine, app, signal, true, async ({ name, relay, active, connect, start }) => {
    const call = (body: Exchange) => {
      active.throwIfAborted();
      return send({ ...fence, ...body }, active);
    };
    const saved = restore.parse(await call({ action: "restore" }));
    let current = saved.revision;
    if ((current === 0) !== (saved.archive === undefined)) throw new Error("Missing app checkpoint.");
    let hash = saved.archive === undefined ? undefined : await restoreData(engine, relay, active, saved.archive);
    await start();
    await waitForApp(connect, active);

    let nextSave = 0;
    async function save(result: { requestId: string; reply: RelayReply } | { drain: true } | undefined) {
      // Freeze all writers, including SQLite WAL/journal changes. Leave the
      // source frozen on a failed commit or a handoff until the watchdog exits.
      await engine.execute(["pause", name], 5000, active);
      const snapshot = await snapshotData(engine, relay, active, hash);
      const ack = commit.parse(await call({ action: "commit", revision: current, ...result,
        ...(snapshot.archive && { archive: snapshot.archive }) }));
      if (ack.revision !== current + 1) throw new Error("Stale app checkpoint.");
      current = ack.revision;
      hash = snapshot.hash;
      nextSave = Date.now() + 10_000;
      if (!result || !("drain" in result)) await engine.execute(["unpause", name], 5000, active);
    }

    await save(undefined);
    let leaving = false;
    let drained!: () => void;
    const frozen = new Promise<void>(resolve => { drained = resolve; });
    onReady(() => {
      leaving = true;
      return frozen;
    });

    while (!leaving) {
      const { request, drain } = next.parse(await call({ action: "next", revision: current }));
      if (drain) break;
      if (request) {
        const reply = await exchange(connect, request, AbortSignal.any([active, AbortSignal.timeout(30_000)]));
        await save({ requestId: request.id, reply });
      } else if (!leaving) {
        if (Date.now() >= nextSave) await save(undefined);
        else await delay(100, undefined, { signal: active }); // Bound polling even if the server returns early.
      }
    }
    await save({ drain: true });
    drained();
    if (!active.aborted) await new Promise<void>(resolve => active.addEventListener("abort", () => resolve(), { once: true }));
  });
}
