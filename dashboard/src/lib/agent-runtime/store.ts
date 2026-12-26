import "server-only";
import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readdir, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { AgentError } from "./errors";
import type { AgentScope, AgentSession } from "./types";

const runtime = globalThis as typeof globalThis & { switchyardSessionLocks?: Map<string, Promise<void>> };
const locks = runtime.switchyardSessionLocks ??= new Map();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function exclusive<T>(file: string, operation: () => Promise<T>): Promise<T> {
  const previous = locks.get(file);
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  locks.set(file, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (locks.get(file) === current) locks.delete(file);
  }
}

function defaultDirectory() {
  const data = process.env.SWITCHYARD_AGENT_KEY_FILE
    ? dirname(process.env.SWITCHYARD_AGENT_KEY_FILE) : join(homedir(), ".switchyard");
  return process.env.SWITCHYARD_AGENT_SESSIONS_DIR || join(data, "agent-sessions");
}

async function privateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory()) throw new Error("Invalid session directory.");
  if ((stat.mode & 0o777) !== 0o700) await chmod(path, 0o700);
}

function missing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

type SessionFile = AgentScope & { version: 1; id: string; iv: string; tag: string; data: string };

/**
 * One directory per verified principal on this Dokploy installation. Encrypt the
 * redacted JSON too: a pasted, unlabeled password can resemble ordinary prose.
 * Authenticated metadata binds the record to the actor, filename and scope.
 */
export class AgentSessionStore {
  private readonly directory: string;
  private readonly key: Buffer;

  constructor(owner: string, directory = defaultDirectory(), secret = process.env.SWITCHYARD_SESSION_SECRET) {
    if (!owner || !secret) throw new Error("Session storage identity unavailable.");
    // A rotated installation key gets a fresh namespace. Unreadable older
    // records cannot prevent listing or opening sessions under the new key.
    const derive = (purpose: string) => createHmac("sha256", secret)
      .update(JSON.stringify(["agent-runtime", 1, purpose, process.env.DOKPLOY_URL, owner])).digest();
    const identity = derive("directory").toString("hex");
    this.directory = resolve(directory, identity);
    this.key = derive("storage");
  }

  private file(id: string) {
    if (!uuid.test(id)) throw new AgentError(400, "Invalid session ID.");
    return join(this.directory, `${id}.json`);
  }

  private metadata({ id, projectId, environmentId }: AgentScope & { id: string }) {
    return Buffer.from(JSON.stringify([1, id, projectId, environmentId]));
  }

  private async persist(session: AgentSession) {
    const file = this.file(session.id);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(this.metadata(session));
    const data = Buffer.concat([cipher.update(JSON.stringify(session)), cipher.final()]);
    const record: SessionFile = {
      version: 1, id: session.id, projectId: session.projectId, environmentId: session.environmentId,
      iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64"),
    };
    const temp = `${file}.${randomUUID()}.tmp`;
    const handle = await open(temp, "wx", 0o600);
    try {
      try {
        await handle.writeFile(JSON.stringify(record));
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, file);
      // Persist the rename before an approved effect can leave this process.
      if (process.platform !== "win32") {
        const folder = await open(this.directory, "r");
        try { await folder.sync(); } finally { await folder.close(); }
      }
    } finally {
      await unlink(temp).catch(() => undefined);
    }
  }

  async create(session: AgentSession) {
    await privateDirectory(dirname(this.directory));
    await privateDirectory(this.directory);
    const file = this.file(session.id);
    await exclusive(file, async () => {
      if (await lstat(file).catch((error) => { if (!missing(error)) throw error; })) {
        throw new AgentError(409, "Session already exists.");
      }
      await this.persist(session);
    });
  }

  async get(id: string): Promise<AgentSession> {
    const file = this.file(id);
    let raw: string;
    try { raw = await readFile(file, "utf8"); }
    catch (error) {
      if (missing(error)) throw new AgentError(404, "Session not found.");
      throw error;
    }
    const record: SessionFile = JSON.parse(raw);
    if (record.version !== 1 || record.id !== id) throw new Error("Invalid session record.");
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(record.iv, "base64"), { authTagLength: 16 });
    decipher.setAAD(this.metadata(record));
    decipher.setAuthTag(Buffer.from(record.tag, "base64"));
    const data = Buffer.concat([decipher.update(Buffer.from(record.data, "base64")), decipher.final()]);
    return JSON.parse(data.toString("utf8"));
  }

  async list(scope: AgentScope): Promise<AgentSession[]> {
    const files = await readdir(this.directory).catch((error) => {
      if (missing(error)) return [];
      throw error;
    });
    const sessions: AgentSession[] = [];
    for (const file of files) {
      if (!file.endsWith(".json") || !uuid.test(file.slice(0, -5))) continue;
      const session = await this.get(file.slice(0, -5)).catch((error) => {
        if (!(error instanceof AgentError && error.status === 404)) throw error;
      });
      if (session && session.projectId === scope.projectId && session.environmentId === scope.environmentId) {
        sessions.push(session);
      }
    }
    return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** Re-read under the lock. The caller can durably claim an approval before I/O. */
  async update<T>(id: string, operation: (session: AgentSession, checkpoint: () => Promise<void>) => Promise<T>) {
    return exclusive(this.file(id), async () => {
      const session = await this.get(id);
      const checkpoint = async () => {
        session.updatedAt = new Date().toISOString();
        await this.persist(session);
      };
      const result = await operation(session, checkpoint);
      await checkpoint();
      return result;
    });
  }

  async delete(id: string, authorize: (session: AgentSession) => void) {
    const file = this.file(id);
    await exclusive(file, async () => {
      authorize(await this.get(id));
      await unlink(file);
    });
  }
}
