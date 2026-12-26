import "server-only";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import type { RouteRequest } from "../compute-router/types";
import type { DeadLetterEntry, WireTraceRecord } from "./types";
import { isWireId, requireValid, WireBusError } from "./validation";

export interface Delivery {
  readonly trace: WireTraceRecord;
  readonly request: RouteRequest;
  readonly deadLetter?: DeadLetterEntry;
}

// A single atomic replacement covers the entire delivery, including its DLQ
// transition and new effects. Retention can drop the projection independently.
interface Receipt {
  readonly idHash: string;
  readonly deliveryKey: string;
  readonly committedEffects: readonly string[];
  readonly delivery?: Delivery;
}

const MAX_RECEIPTS = 16_384;
const MAX_FILE_BYTES = 128 * 1024;
// Invalidate another in-process store even on filesystems with coarse mtimes.
let generation = 0;
const storageFailure = () => new WireBusError(503, "WIRE_STORAGE_UNAVAILABLE");
export const conflict = () => new WireBusError(409, "DELIVERY_CONFLICT");

export function digest(...fields: string[]) {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export function defaultDirectory() {
  const key = process.env.SWITCHYARD_AGENT_KEY_FILE?.trim();
  return process.env.SWITCHYARD_WIRE_BUS_DIR?.trim()
    || path.join(key ? path.dirname(key) : path.join(process.cwd(), "data"), "wire-bus");
}

export function projectPath(baseDir: string, projectId: string) {
  requireValid(isWireId(projectId));
  return path.resolve(baseDir, digest(process.env.DOKPLOY_URL ?? "", projectId));
}

function directoryStamp(dir: string) {
  const stat = lstatSync(dir, { bigint: true });
  if (!stat.isDirectory()) throw storageFailure();
  return stat.ino + ":" + stat.mtimeNs;
}

/**
 * Like pending-changes this targets one dashboard writer. No await or network
 * call occurs between reading the indexes and publishing the receipt. A cold
 * load rebuilds indexes only from authenticated, completely renamed files.
 */
export class ProjectJournal {
  private revision = generation;
  private readonly receipts = new Map<string, Receipt>();
  private readonly byDelivery = new Map<string, Receipt>();
  private readonly committedEffects = new Set<string>();
  private readonly traces = new Map<string, Delivery>();
  private stamp: string;

  constructor(readonly directory: string, private readonly secret: string, private readonly maxTraces: number) {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      this.stamp = directoryStamp(directory);
      const entries = readdirSync(directory);
      for (const file of entries) {
        if (file.endsWith(".tmp")) continue;
        if (!/^[0-9a-f]{64}\.json$/.test(file)) throw storageFailure();
        const location = path.join(directory, file);
        const stat = lstatSync(location);
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw storageFailure();
        const { receipt, mac }: { receipt: Receipt; mac: string } = JSON.parse(readFileSync(location, "utf8"));
        if (file !== receipt.idHash + ".json" ||
            !timingSafeEqual(this.sign(receipt), Buffer.from(mac, "hex")) ||
            this.byDelivery.has(receipt.deliveryKey)) throw storageFailure();
        this.index(receipt);
      }
    } catch { throw storageFailure(); }
  }

  current(directory: string) {
    return directory === this.directory && this.revision === generation && this.stamp === directoryStamp(directory);
  }

  private sign(receipt: Receipt) {
    return createHmac("sha256", this.secret)
      .update("switchyard/wire-receipt/v1\0").update(path.basename(this.directory))
      .update(JSON.stringify(receipt)).digest();
  }

  private index(receipt: Receipt) {
    this.receipts.set(receipt.idHash, receipt);
    this.byDelivery.set(receipt.deliveryKey, receipt);
    for (const key of receipt.committedEffects) this.committedEffects.add(key);
    if (receipt.delivery) this.traces.set(receipt.idHash, receipt.delivery);
    else this.traces.delete(receipt.idHash);
  }

  private persist(receipt: Receipt) {
    const file = path.join(this.directory, receipt.idHash + ".json");
    const temp = file + "." + randomUUID() + ".tmp";
    const bytes = JSON.stringify({ receipt, mac: this.sign(receipt).toString("hex") });
    if (Buffer.byteLength(bytes) > MAX_FILE_BYTES) throw new WireBusError(413, "TRACE_TOO_LARGE");
    try {
      const fd = openSync(temp, "wx", 0o600);
      try {
        writeFileSync(fd, bytes);
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(temp, file);
      this.revision = ++generation;
      this.index(receipt);
      this.stamp = directoryStamp(this.directory);
      // Persist the directory entry as well as the contents on Linux.
      if (process.platform === "linux") {
        const parent = openSync(this.directory, "r");
        try { fsyncSync(parent); } finally { closeSync(parent); }
      }
    } catch {
      try { unlinkSync(temp); } catch { /* No published receipt to remove. */ }
      throw storageFailure();
    }
  }

  values() { return this.traces.values(); }

  existing(wireId: string, key: string) {
    const receipt = this.byDelivery.get(digest(wireId, key));
    if (receipt && !receipt.delivery) throw new WireBusError(409, "RECEIPT_RETAINED");
    return receipt?.delivery;
  }

  get(id: string) {
    requireValid(isWireId(id));
    const record = this.traces.get(digest(id));
    if (!record) throw new WireBusError(404, "ENVELOPE_NOT_FOUND");
    return record;
  }

  makeRoom(id: string, now: number) {
    if (this.receipts.has(digest(id))) throw conflict();
    // Never make room by forgetting a deduplication key or dropping pending work.
    const full = () => new WireBusError(507, "WIRE_STORAGE_FULL");
    if (this.receipts.size >= MAX_RECEIPTS) throw full();
    while (this.traces.size >= this.maxTraces) {
      const oldest = Array.from(this.traces.values())
        .filter(({ trace }) => trace.status === "succeeded" ||
          (trace.envelope.deadLetter && Date.parse(trace.envelope.deadLetter.expiresAt) <= now))
        .sort((a, b) => a.trace.updatedAt.localeCompare(b.trace.updatedAt))[0];
      if (!oldest) throw full();
      const prior = this.receipts.get(digest(oldest.trace.envelope.id))!;
      this.persist({ ...prior, delivery: undefined });
    }
  }

  committed(key: string, targetNodeId: string) {
    return this.committedEffects.has(digest(key, targetNodeId));
  }

  // Reserve room for the longest possible attempt, including routing,
  // failure evidence, and the signed receipt, before reserving compute.
  preflight(delivery: Delivery) {
    if (Buffer.byteLength(JSON.stringify(delivery)) + 8192 > MAX_FILE_BYTES) {
      throw new WireBusError(413, "TRACE_TOO_LARGE");
    }
  }

  save(delivery: Delivery, effectTarget?: string) {
    const { envelope, wireId } = delivery.trace;
    const idHash = digest(envelope.id);
    const committedEffects = [...(this.receipts.get(idHash)?.committedEffects ?? [])];
    if (effectTarget) {
      if (this.committed(envelope.idempotencyKey, effectTarget)) throw conflict();
      committedEffects.push(digest(envelope.idempotencyKey, effectTarget));
    }
    this.persist({ idHash, deliveryKey: digest(wireId, envelope.idempotencyKey), committedEffects, delivery });
  }
}
