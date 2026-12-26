import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { initialState, State } from './model.js';

interface AuditEntry {
  id: string;
  timestamp: string;
  event: string;
  message: string;
  details?: unknown;
}

/** Only one running bridge owns this store. The bridge serializes state updates. */
export class Store {
  private readonly history: AuditEntry[] = [];

  private constructor(public state: State, private readonly file?: string) {}

  static async open(env: NodeJS.ProcessEnv) {
    const file = env.STATE_FILE || undefined;
    if (file) {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      try {
        return new Store(State.parse(JSON.parse(await readFile(file, 'utf8'))), file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    const overrides = env.DEVICES_FILE ? JSON.parse(await readFile(env.DEVICES_FILE, 'utf8')) : [];
    return new Store(initialState(overrides), file);
  }

  async update(change: (draft: State) => void) {
    const next = structuredClone(this.state);
    change(next);
    if (this.file) {
      const temp = this.file + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
        await rename(temp, this.file);
      } finally {
        await rm(temp, { force: true });
      }
    }
    this.state = next;
  }

  async log(event: string, message: string, details?: unknown) {
    const entry = { id: randomUUID(), timestamp: new Date().toISOString(), event, message, details };
    if (this.file) {
      await appendFile(this.file + '.audit.jsonl', JSON.stringify(entry) + '\n', { mode: 0o600 });
    } else {
      this.history.push(entry);
    }
  }

  /** Page newest first without loading the entire append-only log at startup. */
  async audit(limit: number, before: string | null) {
    if (!this.file) {
      const end = before ? this.history.findIndex(entry => entry.id === before) : this.history.length;
      return end < 0 ? [] : this.history.slice(Math.max(0, end - limit), end).reverse();
    }
    const file = await open(this.file + '.audit.jsonl', 'a+', 0o600);
    const entries: AuditEntry[] = [];
    try {
      let pos = (await file.stat()).size;
      let remainder: Buffer = Buffer.alloc(0);
      while (pos > 0 && entries.length < limit) {
        const length = Math.min(pos, 64 * 1024);
        pos -= length;
        const chunk = Buffer.alloc(length);
        await file.read(chunk, 0, length, pos);
        const bytes = Buffer.concat([chunk, remainder]);
        const start = pos === 0 ? 0 : bytes.indexOf(10) < 0 ? bytes.length : bytes.indexOf(10) + 1;
        remainder = bytes.subarray(0, start);
        for (const line of bytes.toString('utf8', start).split('\n').reverse()) {
          if (!line) continue;
          const entry: AuditEntry = JSON.parse(line);
          if (!before) entries.push(entry);
          if (entry.id === before) before = null;
          if (entries.length === limit) break;
        }
      }
      return entries;
    } finally {
      await file.close();
    }
  }
}
