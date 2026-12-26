import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AuditEvent, Status } from "./audit.js";
import { IngestError, parseLedger } from "./ingest.js";
import { reconcile, validateOptions } from "./match.js";
import { redactPII } from "./privacy.js";
import type { Ledger, Match, MatchOptions } from "./types.js";

export class RequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

type Input = Record<string, unknown>;

export function checkFields(input: Input, allowed: string[]) {
  if (Object.keys(input).some(key => !allowed.includes(key))) {
    throw new RequestError(400, "Unexpected field.");
  }
}

interface Snapshot {
  revision: number;
  batch: number;
  ledger: Ledger;
  options: Required<MatchOptions>;
  history: AuditEvent[];
}

const statuses: Record<AuditEvent["action"], Status> = {
  approve: "approved", resolve: "resolved", ignore: "ignored", reopen: "pending",
};
const maxStateBytes = 64 * 1024 * 1024;
const restoreError = "Cannot restore state.json. Check permissions and the saved ledger and history.";
const sources = ["bank", "invoices", "payouts"] as const;
const labels = { bank: "Bank statement", invoices: "Invoices", payouts: "Payouts and orders" };

// Restore only canonical ledger rows and a consistent decision sequence. A
// valid CSV can expand past the import byte limit when written as JSON, so
// validate individual records under the separate snapshot size bound.
function validSnapshot(saved: Snapshot) {
  const { revision, batch, history, ledger, options } = saved;
  if (Object.keys(saved).length !== 5 || Object.keys(ledger).length !== sources.length ||
      !Number.isSafeInteger(revision) || !Number.isSafeInteger(batch) || batch < 1 ||
      !Array.isArray(history) || revision !== batch + history.length ||
      !isDeepStrictEqual(options, validateOptions(options))) return false;
  for (const source of sources) {
    const rows = ledger[source];
    if (!Array.isArray(rows) || rows.length > 5000 ||
        !rows.every(row => isDeepStrictEqual(row, parseLedger(source, [row])[0]))) return false;
  }

  let current = 0;
  const reviewed = new Set<string>();
  return history.every((event, index) => {
    const { id, action, batch: group, at, note } = event;
    if (Object.keys(event).length !== 6 || typeof id !== "string" || !/^[a-f0-9]{24}$/.test(id) ||
        !Number.isSafeInteger(group) || group < 1 || group < current || group > batch ||
        event.revision !== group + index + 1 || new Date(at).toISOString() !== at ||
        typeof note !== "string" || note.includes("\0") || typeof action !== "string" ||
        !Object.hasOwn(statuses, action)) return false;
    if (group !== current) reviewed.clear();
    current = group;
    if ((action === "reopen") !== reviewed.has(id)) return false;
    if (action === "reopen") reviewed.delete(id);
    else reviewed.add(id);
    return true;
  });
}

function load(path: string): Snapshot {
  let file: number | undefined;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(file);
    if (!info.isFile() || info.size > maxStateBytes) throw new Error();
    const bytes = readFileSync(file);
    const saved: Snapshot = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (bytes.length !== info.size || !validSnapshot(saved)) throw new Error();
    return saved;
  } catch (error) {
    if (file !== undefined || (error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(restoreError);
    }
    return {
      revision: 0, batch: 0, ledger: { bank: [], invoices: [], payouts: [] },
      options: validateOptions({}), history: [],
    };
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

function sample(): Input {
  const read = (file: string) => readFileSync(new URL(`../examples/${file}`, import.meta.url), "utf8");
  return { bank: read("bank.csv"), invoices: read("invoices.csv"), payouts: read("payouts.json") };
}

// One process owns one data directory. Revision check, validation and atomic
// replacement run in one synchronous turn, so competing stale writes fail.
export class State {
  private readonly path: string;
  private snapshot: Snapshot;
  private matches: Match[];

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.path = join(dataDir, "state.json");
    this.snapshot = load(this.path);
    this.matches = reconcile(this.snapshot.ledger, this.snapshot.options);
    const ids = new Set(this.matches.map(item => item.id));
    if (this.snapshot.history.some(event => event.batch === this.snapshot.batch && !ids.has(event.id))) {
      throw new Error(restoreError);
    }
  }

  private commit(next: Snapshot) {
    const json = JSON.stringify(next);
    if (Buffer.byteLength(json) > maxStateBytes) {
      throw new RequestError(507, "Ledger storage is full. Export the audit and archive this data directory.");
    }
    const temp = `${this.path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, json, { mode: 0o600, flag: "wx", flush: true });
      renameSync(temp, this.path);
    } finally {
      rmSync(temp, { force: true });
    }
    this.snapshot = next;
  }

  checkRevision(revision: unknown) {
    if (!Number.isSafeInteger(revision)) throw new RequestError(400, "A revision is required.");
    if (revision !== this.snapshot.revision) {
      throw new RequestError(409, "The ledger has changed. Refresh and review it again.");
    }
  }

  private items() {
    const { batch, history } = this.snapshot;
    const current = new Map<string, Status>();
    for (const event of history) {
      if (event.batch === batch) current.set(event.id, statuses[event.action]);
    }
    return this.matches.map(item => ({ ...item, status: current.get(item.id) ?? "pending" }));
  }

  report() {
    const { revision, batch, history } = this.snapshot;
    return { revision, batch, history, matches: this.items() };
  }

  view() {
    const { ledger, options } = this.snapshot;
    const { matches, ...report } = this.report();
    const counts = {
      bank: ledger.bank.length, invoices: ledger.invoices.length, payouts: ledger.payouts.length,
    };
    return { ...report, items: matches, counts, options };
  }

  replace(input: Input, useSample: boolean) {
    checkFields(input, useSample ? ["revision"] : ["revision", "options", ...sources]);
    if (useSample) input = sample();
    if (!Object.keys(input).some(key => key !== "revision")) {
      throw new RequestError(400, "Select a ledger or matching settings.");
    }
    const { revision, batch, history } = this.snapshot;
    const ledger = { ...this.snapshot.ledger };
    for (const source of sources) {
      if (!(source in input)) continue;
      const text = input[source];
      if (typeof text !== "string") throw new RequestError(400, `Send ${labels[source]} as CSV or JSON text.`);
      try {
        ledger[source] = parseLedger(source, text);
      } catch (error) {
        if (error instanceof IngestError) throw new RequestError(400, `${labels[source]} — ${error.message}`);
        throw error;
      }
    }
    let options = useSample ? validateOptions({}) : this.snapshot.options;
    if ("options" in input) {
      if (!input.options || typeof input.options !== "object" || Array.isArray(input.options)) {
        throw new RequestError(400, "Invalid matching settings.");
      }
      try {
        options = validateOptions({ ...options, ...input.options });
      } catch {
        throw new RequestError(400, "Use a date window of 0–90 days and tolerance of 0–10,000 cents.");
      }
    }
    const matches = reconcile(ledger, options);
    this.commit({ revision: revision + 1, batch: batch + 1, ledger, options, history });
    this.matches = matches;
  }

  find(id: string) {
    const item = this.items().find(item => item.id === id);
    if (!item) throw new RequestError(404, "Item not found.");
    return item;
  }

  act(id: string, input: Input) {
    checkFields(input, ["revision", "action", "note"]);
    const { action, note = "" } = input;
    if (typeof action !== "string" || !Object.hasOwn(statuses, action)) {
      throw new RequestError(400, "Unknown review action.");
    }
    if (typeof note !== "string" || note.length > 1000 || note.includes("\0")) {
      throw new RequestError(400, "Enter a note of at most 1,000 characters.");
    }
    const item = this.find(id);
    if ((action === "reopen") === (item.status === "pending")) {
      throw new RequestError(409, "This action doesn't apply to the current status.");
    }
    const { batch, history } = this.snapshot;
    const revision = this.snapshot.revision + 1;
    const event: AuditEvent = {
      revision, batch, id, at: new Date().toISOString(), action: action as AuditEvent["action"],
      note: redactPII(note.trim()),
    };
    this.commit({ ...this.snapshot, revision, history: [...history, event] });
  }
}
