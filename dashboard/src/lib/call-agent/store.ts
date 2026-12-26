import "server-only";
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { redactAgent, redactCall, redactPII } from "./redact";
import type { CallAgent, CallRecord, Disposition } from "./types";
import { parseAgent, parseDisposition } from "./validation";

type Collections = {
  agents: CallAgent[];
  calls: CallRecord[];
  replay: Record<string, number>;
};

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_CALL_BYTES = 512 * 1024;
const MAX_CALLS = 500;
const MAX_AGENTS = 100;
const STORAGE_ERROR = "Call storage is unavailable. Check the data directory and encryption key.";
export class StoreFullError extends Error {}

// Only callers that have verified the user's membership or authenticated the
// provider may supply a scope. Never construct a path from an org or agent ID.
function collection<K extends keyof Collections>(scope: string, kind: K) {
  const secret = process.env.SWITCHYARD_CALL_ENCRYPTION_SECRET || process.env.SWITCHYARD_SESSION_SECRET;
  if (!secret?.trim() || typeof scope !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(scope)) {
    throw new Error(STORAGE_ERROR);
  }
  const keyFile = process.env.SWITCHYARD_AGENT_KEY_FILE?.trim();
  const directory = process.env.SWITCHYARD_CALL_DATA_DIR?.trim()
    || join(keyFile ? dirname(keyFile) : ".switchyard", "calls");
  const server = kind === "replay" ? "" : process.env.DOKPLOY_URL ?? "";
  const identity = Buffer.from(JSON.stringify(["switchyard:calls:v1", server, scope, kind]));
  const file = join(directory, createHash("sha256").update(identity).digest("hex") + ".enc");
  // Separate keys from session cookies and between organizations/collections.
  const key = createHmac("sha256", secret).update(identity).digest();

  async function read(): Promise<Collections[K]> {
    try {
      // Check the opened inode before allocating the buffer. A broken link
      // must never count as an absent file, especially for replay claims.
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let bytes: Buffer;
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size <= 28 || info.size > MAX_BYTES + 28) throw new Error();
        bytes = await handle.readFile();
        if (bytes.length !== info.size) throw new Error();
      } finally {
        await handle.close();
      }
      const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
      decipher.setAAD(identity);
      decipher.setAuthTag(bytes.subarray(12, 28));
      const plaintext = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
      return JSON.parse(plaintext.toString("utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return (kind === "replay" ? {} : []) as Collections[K];
      }
      // Do not leak filesystem paths or parser diagnostics. Authentication
      // failure must never look like an empty board or an unused nonce.
      throw new Error(STORAGE_ERROR);
    }
  }

  async function persist(data: Collections[K]) {
    const plaintext = Buffer.from(JSON.stringify(data));
    if (plaintext.length > MAX_BYTES) throw new StoreFullError("The call store is full.");
    const temporary = file + "." + randomUUID() + ".tmp";
    try {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(identity);
      const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      await writeFile(temporary, Buffer.concat([iv, cipher.getAuthTag(), encrypted]), {
        mode: 0o600, flag: "wx", flush: true,
      });
      await rename(temporary, file);
    } catch {
      throw new Error(STORAGE_ERROR);
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }

  // mkdir is atomic across Node workers sharing the local volume. Never break
  // a lock on a timer: a paused writer could otherwise admit a duplicate call.
  async function mutate<T>(change: (data: Collections[K]) => T): Promise<T> {
    const lock = file + ".lock";
    await mkdir(directory, { recursive: true, mode: 0o700 }).catch(() => { throw new Error(STORAGE_ERROR); });
    for (let attempt = 0; ; attempt++) {
      try {
        await mkdir(lock, { mode: 0o700 });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 200) throw new Error(STORAGE_ERROR);
        await delay(10 + Math.random() * 20);
      }
    }
    try {
      const data = await read();
      const result = change(data);
      // Rejected replays and missing records leave the file untouched.
      // In particular, a captured event must not force a new encrypted write
      // and fsync each time it is rejected.
      if (result !== false && result !== null) await persist(data);
      return result;
    } finally {
      await rmdir(lock).catch(() => { throw new Error(STORAGE_ERROR); });
    }
  }
  return { read, mutate };
}

export function mutateReplay<T>(scope: string, change: (expiries: Record<string, number>) => T) {
  return collection(scope, "replay").mutate(change);
}

export async function listAgents(scope: string) {
  return collection(scope, "agents").read();
}

export async function getAgent(scope: string, id: string) {
  return (await listAgents(scope)).find(agent => agent.id === id) ?? null;
}

export async function createAgent(scope: string, config: CallAgent) {
  const agent = parseAgent({ ...redactAgent(config), id: randomUUID() });
  return collection(scope, "agents").mutate(agents => {
    if (agents.length >= MAX_AGENTS) throw new StoreFullError("The studio holds up to 100 agents.");
    agents.unshift(agent);
    return agent;
  });
}

export async function updateAgent(scope: string, id: string, config: CallAgent) {
  const agent = parseAgent({ ...redactAgent(config), id });
  return collection(scope, "agents").mutate(agents => {
    const index = agents.findIndex(item => item.id === id);
    if (index < 0) return null;
    agents[index] = agent;
    return agent;
  });
}

function remove(records: { id: string }[], id: string): boolean {
  const index = records.findIndex(record => record.id === id);
  if (index < 0) return false;
  records.splice(index, 1);
  return true;
}

export async function deleteAgent(scope: string, id: string) {
  return collection(scope, "agents").mutate(agents => remove(agents, id));
}

export async function listCalls(scope: string) {
  return collection(scope, "calls").read();
}

export async function getCall(scope: string, id: string) {
  return (await listCalls(scope)).find(call => call.id === id) ?? null;
}

// Accept a server-generated result only. Copy explicitly so raw provider
// metadata, caller-controlled IDs and dispositions never enter the file.
export async function createCall(
  scope: string,
  result: Omit<CallRecord, "id" | "createdAt" | "disposition" | "fieldLabels">,
  schema: CallAgent["fields"] = [],
) {
  const call = redactCall<CallRecord>({
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    disposition: "New",
    agentId: result.agentId,
    agentName: redactPII(result.agentName),
    source: result.source,
    transcript: result.transcript,
    fields: result.fields,
    // Preserve the meaning of custom fields after the agent changes or is deleted.
    fieldLabels: Object.fromEntries(schema
      .filter(field => Object.hasOwn(result.fields, field.key))
      .map(field => [field.key, redactPII(field.label)])),
    activeNode: result.activeNode,
    afterHours: result.afterHours,
    escalation: result.escalation,
    missed: result.missed,
  });
  if (Buffer.byteLength(JSON.stringify(call)) > MAX_CALL_BYTES) {
    throw new StoreFullError("This call exceeds the recording limit.");
  }
  return collection(scope, "calls").mutate(calls => {
    calls.unshift(call);
    calls.splice(MAX_CALLS);
    // Reserve enough room for a disposition change on every retained call.
    let bytes = 2;
    const full = calls.findIndex(item => {
      bytes += Buffer.byteLength(JSON.stringify(item)) + 32;
      return bytes > MAX_BYTES;
    });
    if (full >= 0) calls.splice(full);
    return call;
  });
}

export async function updateDisposition(scope: string, id: string, disposition: Disposition) {
  return collection(scope, "calls").mutate(calls => {
    const call = calls.find(item => item.id === id);
    if (!call) return null;
    call.disposition = parseDisposition(disposition);
    return call;
  });
}

export async function deleteCall(scope: string, id: string) {
  return collection(scope, "calls").mutate(calls => remove(calls, id));
}
