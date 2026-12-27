import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import { readJSON, withFile, withFilePath } from './context.js';
import { HttpError, parseJSON } from './http.js';
import { initialState, maxStoredItems, State } from './model.js';

interface AuditEntry {
  id: string;
  timestamp: string;
  event: string;
  message: string;
  details?: unknown;
}

const maxStateMiB = 8;
const maxEntryBytes = 64 * 1024;

/** Only one running bridge owns this store. The bridge serializes state updates. */
export class Store {
  private readonly history: AuditEntry[] = [];

  private constructor(public state: State, private readonly file?: string) {}

  static async open(env: NodeJS.ProcessEnv) {
    const file = env.STATE_FILE || undefined;
    if (file) {
      const snapshot = await readJSON(file, maxStateMiB, true).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      await withFilePath(file + '.audit.jsonl', false, async () => {});
      if (snapshot !== undefined) return new Store(State.parse(snapshot), file);
    }
    const overrides = env.DEVICES_FILE ? await readJSON(env.DEVICES_FILE) : [];
    return new Store(initialState(overrides), file);
  }

  async update(change: (draft: State) => void) {
    const next = structuredClone(this.state);
    change(next);
    if (next.approvals.length > maxStoredItems || next.routines.length > maxStoredItems) {
      throw new HttpError(409, 'Limit of ' + maxStoredItems + ' pending approvals or routines reached');
    }
    if (this.file) {
      const snapshot = JSON.stringify(next);
      if (Buffer.byteLength(snapshot) > maxStateMiB * 1024 * 1024) {
        throw new HttpError(409, 'State storage limit reached');
      }
      await withFilePath(this.file, false, async path => {
        const temp = path + '.' + randomUUID() + '.tmp';
        try {
          await writeFile(temp, snapshot, { flag: 'wx', mode: 0o600, flush: true });
          await rename(temp, path);
        } finally {
          await rm(temp, { force: true });
        }
      });
    }
    this.state = next;
  }

  async log(event: string, message: string, details?: unknown) {
    const entry = { id: randomUUID(), timestamp: new Date().toISOString(), event, message, details };
    const line = JSON.stringify(entry) + '\n';
    if (Buffer.byteLength(line) > maxEntryBytes) throw new HttpError(413, 'Audit entry too large');
    if (this.file) {
      const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND;
      await withFile(this.file + '.audit.jsonl', flags, file => file.appendFile(line));
    } else {
      this.history.push(entry);
      if (this.history.length > 1000) this.history.shift();
    }
  }

  /** Page newest first without loading the entire append-only log at startup. */
  async audit(limit: number, before: string | null) {
    if (!this.file) {
      const end = before ? this.history.findIndex(entry => entry.id === before) : this.history.length;
      return end < 0 ? [] : this.history.slice(Math.max(0, end - limit), end).reverse();
    }
    return withFile(this.file + '.audit.jsonl', constants.O_RDONLY | constants.O_CREAT, async file => {
      const entries: AuditEntry[] = [];
      let pos = (await file.stat()).size;
      let remainder: Buffer = Buffer.alloc(0);
      while (pos > 0 && entries.length < limit) {
        const length = Math.min(pos, maxEntryBytes);
        pos -= length;
        const chunk = Buffer.alloc(length);
        const { bytesRead } = await file.read(chunk, 0, length, pos);
        if (bytesRead !== length) throw new Error('Incomplete audit read');
        const bytes = Buffer.concat([chunk, remainder]);
        const start = pos === 0 ? 0 : bytes.indexOf(10) < 0 ? bytes.length : bytes.indexOf(10) + 1;
        if (start > maxEntryBytes) throw new Error('Invalid audit entry size');
        remainder = bytes.subarray(0, start);
        for (const line of bytes.toString('utf8', start).split('\n').reverse()) {
          if (!line) continue;
          if (Buffer.byteLength(line) >= maxEntryBytes) throw new Error('Invalid audit entry size');
          const entry = parseJSON(Buffer.from(line)) as AuditEntry;
          if (!before) entries.push(entry);
          if (entry.id === before) before = null;
          if (entries.length === limit) break;
        }
      }
      return entries;
    });
  }
}
