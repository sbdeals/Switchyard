import "server-only";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readdirSync, readlinkSync } from "node:fs";
import path from "node:path";
import type { RouteRequest } from "../compute-router/types";
import { directoryStamp, publish, readRegular, storageFailure } from "./storage";
import type { DeadLetterEntry, SwitchyardEnvelope, WireTraceRecord } from "./types";
import { isWireId, requireValid, safeTrace, WireBusError } from "./validation";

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
  // Pass 1 compacted receipts did not retain this binding.
  readonly operation?: string;
  readonly binding?: string;
  readonly committedEffects: readonly string[];
  readonly delivery?: Delivery;
}

const MAX_RECEIPTS = 16_384;
const MAX_FILE_BYTES = 128 * 1024;
export const conflict = () => new WireBusError(409, "DELIVERY_CONFLICT");

export function digest(...fields: string[]) {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export function defaultDirectory() {
  const key = process.env.SWITCHYARD_AGENT_KEY_FILE?.trim();
  return process.env.SWITCHYARD_WIRE_BUS_DIR?.trim()
    || path.join(/*turbopackIgnore: true*/ key ? path.dirname(key) : path.join(/*turbopackIgnore: true*/ process.cwd(), "data"), "wire-bus");
}

export function projectPath(baseDir: string, projectId: string) {
  requireValid(isWireId(projectId));
  const directory = path.resolve(/*turbopackIgnore: true*/ baseDir, digest(process.env.DOKPLOY_URL ?? "", projectId));
  // macOS reports temporary directories under /var or /tmp. Pin only these
  // system links to their known targets before deriving lock and receipt paths.
  // Resolving the full path here would hide untrusted links from prepare().
  const alias = process.platform === "darwin" && directory.match(/^\/(?:var|tmp)(?=\/)/)?.[0];
  if (alias) {
    try {
      const target = readlinkSync(alias);
      if (target === "private" + alias || target === "/private" + alias) return "/private" + directory;
    } catch { /* A real directory still goes through the ordinary ancestor checks. */ }
  }
  return directory;
}

function binding(envelope: SwitchyardEnvelope) {
  return digest(envelope.scope.tenantId, envelope.scope.environmentId, envelope.dataClass, envelope.schema, envelope.contentId);
}

/** Open and update this index only under the project's exclusive lock. */
export class ProjectJournal {
  private readonly bindings = new Map<string, string>();
  private readonly receipts = new Map<string, Receipt>();
  private readonly byDelivery = new Map<string, Receipt>();
  private readonly committedEffects = new Set<string>();
  private readonly traces = new Map<string, Delivery>();
  private stamp: string;
  revision?: string;

  constructor(readonly directory: string, private readonly secret: string, private readonly maxTraces: number) {
    try {
      this.stamp = directoryStamp(directory);
      const entries = readdirSync(directory);
      for (const file of entries) {
        if (file.endsWith(".tmp")) continue;
        if (!/^[0-9a-f]{64}\.json$/.test(file)) throw storageFailure();
        const location = path.join(/*turbopackIgnore: true*/ directory, file);
        const bytes = readRegular(location, MAX_FILE_BYTES);
        const { receipt, mac }: { receipt: Receipt; mac: string } = JSON.parse(bytes);
        if (file !== receipt.idHash + ".json" || typeof mac !== "string" || !/^[a-f0-9]{64}$/.test(mac)
            || !timingSafeEqual(this.sign(receipt), Buffer.from(mac, "hex"))
            || bytes !== JSON.stringify({ receipt, mac })
            || this.receipts.size >= MAX_RECEIPTS || this.byDelivery.has(receipt.deliveryKey)
            || receipt.committedEffects.some(key => this.committedEffects.has(key))) throw storageFailure();
        // Recover bindings from older signed traces only after verifying the
        // original signature and the current disclosure policy.
        if (receipt.delivery && !safeTrace(receipt.delivery.trace)) throw storageFailure();
        this.index(receipt);
      }
    } catch { throw storageFailure(); }
  }

  current(directory: string, previous?: string) {
    return directory === this.directory && !!previous && this.revision === previous && this.stamp === directoryStamp(directory);
  }

  private sign(receipt: Receipt) {
    return createHmac("sha256", this.secret)
      .update("switchyard/wire-receipt/v1\0").update(path.basename(this.directory))
      .update(JSON.stringify(receipt)).digest();
  }

  private index(receipt: Receipt) {
    const envelope = receipt.delivery?.trace.envelope;
    const operation = receipt.operation ?? envelope?.idempotencyKey;
    const fingerprint = receipt.binding ?? (envelope && binding(envelope));
    if (operation && fingerprint) {
      const previous = this.bindings.get(operation);
      if (previous && previous !== fingerprint) throw storageFailure();
      this.bindings.set(operation, fingerprint);
    }
    this.receipts.set(receipt.idHash, receipt);
    this.byDelivery.set(receipt.deliveryKey, receipt);
    for (const key of receipt.committedEffects) this.committedEffects.add(key);
    if (receipt.delivery) this.traces.set(receipt.idHash, receipt.delivery);
    else this.traces.delete(receipt.idHash);
  }

  private encode(receipt: Receipt) {
    return JSON.stringify({ receipt, mac: this.sign(receipt).toString("hex") });
  }

  // An in-place truncation changes the file without changing the directory
  // stamp. Never acknowledge or replay such a cached receipt.
  private verify(receipt: Receipt) {
    const file = path.join(/*turbopackIgnore: true*/ this.directory, receipt.idHash + ".json");
    if (readRegular(file, MAX_FILE_BYTES) !== this.encode(receipt)) throw storageFailure();
  }

  private persist(receipt: Receipt) {
    const file = path.join(/*turbopackIgnore: true*/ this.directory, receipt.idHash + ".json");
    const bytes = this.encode(receipt);
    if (Buffer.byteLength(bytes) > MAX_FILE_BYTES) throw new WireBusError(413, "TRACE_TOO_LARGE");
    this.stamp = publish(this.directory, this.stamp, file, bytes);
    this.index(receipt);
  }

  // Pin classification and original bytes across fan-out, including while a
  // delivery is pending and after its detailed trace has been compacted.
  checkBinding(envelope: SwitchyardEnvelope) {
    const prior = this.bindings.get(envelope.idempotencyKey);
    if (prior && prior !== binding(envelope)) throw conflict();
  }

  values() { return this.traces.values(); }

  existing(wireId: string, key: string) {
    const receipt = this.byDelivery.get(digest(wireId, key));
    if (receipt) this.verify(receipt);
    if (receipt && !receipt.delivery) throw new WireBusError(409, "RECEIPT_RETAINED");
    return receipt?.delivery;
  }

  get(id: string) {
    requireValid(isWireId(id));
    const receipt = this.receipts.get(digest(id));
    if (!receipt?.delivery) throw new WireBusError(404, "ENVELOPE_NOT_FOUND");
    this.verify(receipt);
    return receipt.delivery;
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
      this.verify(prior);
      const { envelope } = oldest.trace;
      this.persist({ ...prior, operation: envelope.idempotencyKey, binding: binding(envelope), delivery: undefined });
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
    this.persist({
      idHash, deliveryKey: digest(wireId, envelope.idempotencyKey), committedEffects, delivery,
      operation: envelope.idempotencyKey, binding: binding(envelope),
    });
  }
}
