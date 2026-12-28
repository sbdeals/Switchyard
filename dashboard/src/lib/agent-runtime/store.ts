import "server-only";
import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { AgentError } from "./errors";
import type { AgentScope, AgentSession } from "./types";

const runtime = globalThis as typeof globalThis & { switchyardSessionLocks?: Map<string, Promise<void>> };
const locks = runtime.switchyardSessionLocks ??= new Map();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_FILE_BYTES = 12 * 1024 * 1024;
class InvalidRecord extends Error {
  constructor() { super("Invalid session record."); }
}

export function checkRecordId(id: string) {
  if (typeof id !== "string" || !uuid.test(id)) throw new AgentError(400, "Invalid record ID.");
}

async function exclusive<T>(file: string, operation: () => Promise<T>): Promise<T> {
  const previous = locks.get(file);
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  locks.set(file, current);
  await previous;
  try {
    // Separate Next workers do not share globalThis. A second writer must
    // fail closed, including after an interrupted approval. Never steal a lock
    // based on its age, since a backend call can still be in progress.
    const lock = file + ".lock";
    const handle = await open(/*turbopackIgnore: true*/ lock, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") throw new AgentError(409, "Session is locked. Refresh before trying again.");
      if (missing(error)) throw new AgentError(404, "Session not found.");
      throw error;
    });
    try {
      await handle.close();
      return await operation();
    } finally {
      await unlink(lock);
    }
  } finally {
    release();
    if (locks.get(file) === current) locks.delete(file);
  }
}

function defaultDirectory() {
  const data = process.env.SWITCHYARD_AGENT_KEY_FILE
    ? dirname(process.env.SWITCHYARD_AGENT_KEY_FILE) : join(homedir(), ".switchyard");
  return process.env.SWITCHYARD_AGENT_SESSIONS_DIR || join(/*turbopackIgnore: true*/ data, "agent-sessions");
}

async function privateDirectory(path: string, create: boolean) {
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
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
    // Keep pre-hardening journals out of API responses. Their prose was
    // filtered under a different policy and may contain unavailable secrets.
    const derive = (purpose: string) => createHmac("sha256", secret)
      .update(JSON.stringify(["agent-runtime", 2, purpose, process.env.DOKPLOY_URL, owner])).digest();
    const identity = derive("directory").toString("hex");
    this.directory = resolve(/*turbopackIgnore: true*/ directory, identity);
    this.key = derive("storage");
  }

  private file(id: string) {
    checkRecordId(id);
    return join(/*turbopackIgnore: true*/ this.directory, `${id}.json`);
  }

  private async checkDirectory(create = false) {
    try {
      await privateDirectory(dirname(this.directory), create);
      await privateDirectory(this.directory, create);
    } catch (error) {
      if (missing(error)) throw new AgentError(404, "Session not found.");
      throw error;
    }
  }

  private async syncDirectory() {
    if (process.platform === "win32") return;
    const folder = await open(this.directory, "r");
    try { await folder.sync(); } finally { await folder.close(); }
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
    const encoded = JSON.stringify(record);
    if (Buffer.byteLength(encoded) > MAX_FILE_BYTES) throw new AgentError(409, "Session size limit reached. Start a new session.");
    const temp = `${file}.${randomUUID()}.tmp`;
    const handle = await open(/*turbopackIgnore: true*/ temp, "wx", 0o600);
    try {
      try {
        await handle.writeFile(encoded);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, file);
      // Persist the rename before an approved effect can leave this process.
      await this.syncDirectory();
    } finally {
      await unlink(temp).catch(() => undefined);
    }
  }

  async create(session: AgentSession) {
    const file = this.file(session.id);
    await this.checkDirectory(true);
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
    await this.checkDirectory();
    try {
      const stat = await lstat(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE_BYTES) throw new InvalidRecord();
      const handle = await open(/*turbopackIgnore: true*/ file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const current = await handle.stat();
        if (!current.isFile() || current.nlink !== 1 || current.size > MAX_FILE_BYTES) throw new InvalidRecord();
        if ((current.mode & 0o777) !== 0o600) await handle.chmod(0o600);
        raw = await handle.readFile("utf8");
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (missing(error)) throw new AgentError(404, "Session not found.");
      throw error;
    }
    try {
      const record: SessionFile = JSON.parse(raw);
      if (record.version !== 1 || record.id !== id || typeof record.iv !== "string" || record.iv.length !== 16
        || typeof record.tag !== "string" || record.tag.length !== 24 || typeof record.data !== "string") throw new InvalidRecord();
      const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(record.iv, "base64"), { authTagLength: 16 });
      decipher.setAAD(this.metadata(record));
      decipher.setAuthTag(Buffer.from(record.tag, "base64"));
      const data = Buffer.concat([decipher.update(Buffer.from(record.data, "base64")), decipher.final()]);
      const session: AgentSession = JSON.parse(data.toString("utf8"));
      if (session.id !== id || session.projectId !== record.projectId || session.environmentId !== record.environmentId
        || ![session.resources, session.snapshots, session.turns, session.approvals, session.handoffs].every(Array.isArray)) {
        throw new InvalidRecord();
      }
      return session;
    } catch {
      // Parser diagnostics may quote file contents. Never propagate them.
      throw new InvalidRecord();
    }
  }

  async list(scope: AgentScope): Promise<AgentSession[]> {
    const files = await this.checkDirectory().then(() => readdir(this.directory)).catch((error) => {
      if (missing(error) || (error instanceof AgentError && error.status === 404)) return [];
      throw error;
    });
    const sessions: AgentSession[] = [];
    for (const file of files) {
      if (!file.endsWith(".json") || !uuid.test(file.slice(0, -5))) continue;
      const session = await this.get(file.slice(0, -5)).catch((error) => {
        if (!(error instanceof InvalidRecord || (error instanceof AgentError && error.status === 404))) throw error;
      });
      if (session && session.projectId === scope.projectId && session.environmentId === scope.environmentId) {
        sessions.push(session);
      }
    }
    return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** Re-read under the lock. The caller can durably claim an approval before I/O. */
  async update<T>(id: string, operation: (session: AgentSession, checkpoint: () => Promise<void>) => Promise<T>) {
    const file = this.file(id);
    await this.checkDirectory();
    return exclusive(file, async () => {
      const session = await this.get(id);
      const checkpoint = async () => {
        if (session.id !== id) throw new InvalidRecord();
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
    await this.checkDirectory();
    await exclusive(file, async () => {
      authorize(await this.get(id));
      await unlink(file);
      await this.syncDirectory();
    });
  }
}
