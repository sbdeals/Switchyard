import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ComputeRouter, type ComputeWorker, type WorkerRef } from "../compute-router";
import { WireBusStore, type DeliveryResult, type WireStoreOptions } from "./index";

vi.mock("server-only", () => ({}));

const now = Date.parse("2026-12-25T14:00:00Z");
const projectId = "intake";
const secret = "deterministic-wire-drill";
const classes = ["public", "internal", "restricted-pii", "private"] as const;
const privateValues = {
  ssn: "123-45-6789", ein: "12-3456789", email: "client@example.invalid", fullName: "Synthetic Taxpayer",
  dob: "1974-02-01", phone: "+1-415-555-0199", routing: "021000021", accountNumber: "008001334492",
  card: "4111111111111111", apiKey: "sk-drill-supersecret", authorization: "Bearer drill-bearer",
  password: "drill-password", cookie: "session=drill-cookie",
};
const sha = (input: string) => createHash("sha256").update(input).digest("hex");
const digestList = (list: string[]) => sha([...list].sort().join("\n"));
const amount = (n: number) => n % 17 + 1;

function worker(ref: WorkerRef): ComputeWorker {
  return {
    ...ref, name: ref.id, endpoint: `https://${ref.id}.invalid`, models: ["model"], maxSlots: 1, activeSlots: 0,
    lastHeartbeatAt: new Date(now).toISOString(), status: "online", heartbeatTtlMs: 15_000,
    costPer1kTokensMicroUsd: 5, supportsDataClasses: classes, // Deliberately overclaim cloud capability.
  };
}

function generate(n: number) {
  return {
    wireId: "mail", targetNodeId: "status", estimatedCostMicroUsd: amount(n),
    preferredWorkerKind: n % 2 ? "cloud-openai" as const : "cloud-anthropic" as const,
    envelope: {
      version: 1, id: "invoice-" + n, graphRevision: "g7", schema: "tax-document@1",
      scope: { tenantId: "firm", projectId, environmentId: "office" },
      traceId: sha("invoice-" + n).slice(0, 32), spanId: sha("span-" + n).slice(0, 16),
      occurredAt: new Date(now).toISOString(), dataClass: n % 6 === 5 ? "private" : classes[n % 3], idempotencyKey: "intake:" + n,
      payload: {
        filingYear: 2025, amount: 101 + n, status: "submitted",
        "1099/~recipient": privateValues, notes: [privateValues.email, privateValues.ssn, privateValues.authorization],
      },
      provenance: { sourceNodeId: "Mail", sourceEventId: "receipt:" + n, trust: "data-only", parentEnvelopeIds: [] },
    },
  };
}

it("recovers 1,000 inputs after in-flight worker kills, lost acknowledgment and a cold store restart", () => {
  const baseDir = mkdtempSync(join(tmpdir(), "wire-drill-"));
  try {
    const budgetMicroUsd = 1_000_000;
    const router = new ComputeRouter({
      budgetMicroUsd, now: () => now,
      workers: [
        worker({ id: "mini", kind: "local-ollama", locality: "local" }),
        worker({ id: "gpu", kind: "local-vllm", locality: "local" }),
        worker({ id: "openai", kind: "cloud-openai", locality: "cloud" }),
        worker({ id: "anthropic", kind: "cloud-anthropic", locality: "cloud" }),
      ],
    });
    const cloud: string[] = [];
    const local: string[] = [];
    const kills = new Set(["invoice-302", "invoice-305"]);
    const options: WireStoreOptions = {
      baseDir, secret, router, now: () => now,
      compute(worker, envelope, request) {
        // Controlled egress sink captures complete worker-bound bytes, including metadata.
        const packet = JSON.stringify({ worker, envelope, request });
        (worker.locality === "cloud" ? cloud : local).push(packet);
        if (kills.delete(envelope.id)) router.heartbeat(worker.id, "offline");
        return request.estimatedCostMicroUsd;
      },
    };
    const commits: string[] = [];
    const responses: string[] = [];
    const collect = (delivery: DeliveryResult) => {
      responses.push(JSON.stringify(delivery));
      if (delivery.committed) commits.push(delivery.trace.envelope.idempotencyKey);
      return delivery;
    };
    const readDisk = () => readdirSync(baseDir, { recursive: true, encoding: "utf8" })
      .filter(file => file.endsWith(".json")).map(file => readFileSync(join(baseDir, file), "utf8"));
    function countLeaks(bytes: string[]) {
      return bytes.filter(text => Object.values(privateValues).some(value => text.includes(value))).length;
    }
    let store = new WireBusStore(options);
    let duplicates = 0;
    let denials = 0;
    for (let i = 0; i < 1000; i++) {
      const n = i < 900 ? i : i - 600; // Redeliver through the outage, even after recovery.
      if (i === 600) {
        const holds = store.listDeadLetters(projectId);
        expect(holds).toHaveLength(101);
        expect(holds.filter(d => d.code === "WORKER_LOST")).toHaveLength(3);
        expect(countLeaks(readDisk())).toBe(0);
        store = new WireBusStore(options);
        expect(collect(store.replayDeadLetter(projectId, "invoice-308")).deadLetter)
          .toMatchObject({ code: "LOCAL_COMPUTE_UNAVAILABLE", attempt: 2, status: "pending" });
        router.heartbeat("mini");
        router.heartbeat("gpu");
      }
      const delivered = collect(store.ingestEnvelope(generate(n)));
      if (delivered.duplicate) duplicates++;
      else if (delivered.deadLetter?.code === "LOCAL_COMPUTE_UNAVAILABLE") denials++;
      if (i === 299) {
        // Kill after the inbox commit but before acknowledgment, then retry after restart.
        expect(delivered.committed).toBe(true);
        store.deadLetterEnvelope(projectId, delivered.trace.envelope.id,
          { code: "WORKER_LOST", errorMessage: privateValues.authorization });
      }
    }
    const letters = store.listDeadLetters(projectId);
    let skipped = 0;
    for (const letter of letters) {
      const replay = collect(store.replayDeadLetter(projectId, letter.envelopeId));
      if (replay.skipped) skipped++;
      expect(replay.trace.status).toBe("succeeded");
      expect(collect(store.replayDeadLetter(projectId, letter.envelopeId)).duplicate).toBe(true);
    }
    const cold = new WireBusStore(options);
    const traces = cold.listTraces(projectId);
    const pending = cold.listDeadLetters(projectId).filter(d => d.status === "pending").length;
    const effects = traces.flatMap(t => t.hops.filter(h => h.effect === "committed").map(() => t.envelope.idempotencyKey));
    const key = createHmac("sha256", secret).update('["switchyard/wire-bus","k1","firm","idempotency"]').digest();
    const expected = Array.from({ length: 900 }, (_, n) => createHmac("sha256", key).update("intake:" + n).digest("hex"));
    const fingerprint = digestList(expected);
    expect(digestList(commits)).toBe(fingerprint);
    expect(digestList(effects)).toBe(fingerprint);
    const expectedCloud = Array.from({ length: 900 }, (_, n) => n).filter(n => n % 3 !== 2).map(n => "invoice-" + n);
    expect(digestList(cloud.map(packet => JSON.parse(packet).envelope.id))).toBe(digestList(expectedCloud));
    expect(local.every(packet => !packet.includes("cloud-"))).toBe(true);
    for (const dataClass of ["restricted-pii", "private"]) {
      expect(traces.filter(t => t.envelope.dataClass === dataClass)).toHaveLength(150);
    }
    const disk = readDisk();
    const budget = router.getStatus().budget;
    expect(budget.spentMicroUsd + budget.remainingMicroUsd).toBe(budgetMicroUsd);
    expect(budget.spentMicroUsd).toBe(expected.reduce((sum, _, n) => sum + amount(n), 0));
    expect(traces.every(t => t.status === "succeeded")).toBe(true);
    const metrics = {
      inputs: 1000, duplicates, unique: traces.length, killedReservations: 2 - kills.size,
      localAttempts: local.length, cloudAttempts: cloud.length, cloudRestricted: cloud.filter(x => x.includes("restricted-pii")).length,
      cloudPrivate: cloud.filter(x => x.includes('"dataClass":"private"')).length,
      localLeaks: countLeaks(local), responseLeaks: countLeaks(responses),
      cloudLeaks: countLeaks(cloud), diskFiles: disk.length, diskLeaks: countLeaks(disk),
      commits: commits.length, duplicateCommits: commits.length - new Set(commits).size,
      initialLocalDenials: denials, deadLetters: letters.length, recovered: letters.length - pending, skipped, pending, budget,
    };
    expect(metrics).toEqual({
      inputs: 1000, duplicates: 100, unique: 900, killedReservations: 2, localAttempts: 302, cloudAttempts: 600,
      cloudRestricted: 0, cloudPrivate: 0, cloudLeaks: 0, localLeaks: 0, responseLeaks: 0,
      diskFiles: 900, diskLeaks: 0, commits: 900, duplicateCommits: 0,
      initialLocalDenials: 98, deadLetters: 101, recovered: 101, skipped: 1, pending: 0,
      budget: { budgetMicroUsd, spentMicroUsd: 8092, reservedMicroUsd: 0, remainingMicroUsd: 991908 },
    });
    console.info("Wire zero-leak drill", JSON.stringify({ ...metrics, receiptSetSha256: fingerprint }));
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
}, 30_000);
