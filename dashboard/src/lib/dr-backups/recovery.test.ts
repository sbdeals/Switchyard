import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dryRunRestore, getRecovery, RecoveryError, rotateSecret, signManaged, verifyManaged,
} from "./index";
import { appendEvent, auditValid, emptyTrail, type AuditTrail } from "./audit";
import { changeRecovery, readRecovery } from "./state";

vi.mock("server-only", () => ({}));

let scope: string;
const name = "BACKUP_SIGNING";
const master = "rotation-test-private";
const data = Buffer.from("test message");
const rotate = (action: string) => rotateSecret(scope, { name, action });

beforeEach(() => {
  scope = randomUUID();
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", master);
  vi.stubEnv("SWITCHYARD_STORE_URL", "");
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("managed signing keys", () => {
  it("requires ordered steps and overlap before revocation, then permits a second rotation", async () => {
    await expect(rotate("cutover")).rejects.toThrow(RecoveryError);
    expect(await rotate("generate")).toMatchObject({ stage: "generated", activeVersion: 1 });
    const oldSignature = await signManaged(scope, name, data);
    await expect(rotate("generate")).rejects.toThrow(RecoveryError);
    await expect(rotate("verify")).rejects.toThrow(RecoveryError);
    expect((await rotate("dual-key")).stage).toBe("dual-key");
    await expect(rotate("cutover")).rejects.toThrow(RecoveryError);
    expect((await rotate("verify")).stage).toBe("verified");
    expect(await signManaged(scope, name, data)).toBe(oldSignature);
    expect(await rotate("cutover")).toMatchObject({ stage: "cutover", activeVersion: 2 });
    const newSignature = await signManaged(scope, name, data);
    expect(newSignature).not.toBe(oldSignature);
    for (const signature of [oldSignature, newSignature]) {
      expect(await verifyManaged(scope, name, data, signature)).toBe(true);
      expect(await verifyManaged(scope, name, Buffer.from("different"), signature)).toBe(false);
    }
    expect(await rotate("revoke")).toMatchObject({ stage: "revoked", activeVersion: 2 });
    expect(await verifyManaged(scope, name, data, oldSignature)).toBe(false);
    expect(await verifyManaged(scope, name, data, newSignature)).toBe(true);
    expect((await readRecovery(scope)).keys[0].alternate).toBeUndefined();
    expect(await rotate("generate")).toMatchObject({ stage: "generated", activeVersion: 2 });
    expect(await signManaged(scope, name, data)).toBe(newSignature);
    expect((await getRecovery(scope, { outcome: "failure" })).audit).toHaveLength(4);
  });

  it("isolates accounts and excludes all wrapped keys and private metadata from responses", async () => {
    const results = await Promise.allSettled([rotate("generate"), rotate("generate")]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const state = await readRecovery(scope);
    const output = JSON.stringify([results, await getRecovery(scope)]);
    expect(output).not.toContain(master);
    expect(output).not.toContain(state.keys[0].active.envelope);
    expect(output).not.toContain(state.keys[0].alternate!.envelope);
    expect(output).not.toMatch(/envelope|alternate|ciphertext|PRIVATE/);
    expect((await getRecovery("different")).rotations).toHaveLength(0);
    await expect(signManaged("different", name, data)).rejects.toThrow(RecoveryError);
    await rotateSecret("different", { name, action: "generate" });
    expect(await verifyManaged("different", name, data, await signManaged(scope, name, data))).toBe(false);
  });

  it("does not cut over if staged key material changed", async () => {
    await rotate("generate");
    await rotate("dual-key");
    await changeRecovery(scope, state => {
      state.keys[0].alternate!.envelope = state.keys[0].active.envelope;
    });
    await expect(rotate("verify")).rejects.toThrow();
    await expect(rotate("cutover")).rejects.toThrow(RecoveryError);
    expect((await getRecovery(scope)).rotations[0].stage).toBe("dual-key");
  });

  it.each([
    { name: "API=123" }, { name: "__proto__" }, { name: "bad-name" }, { action: "constructor" },
    { value: "password-from-client" }, { token: "password-from-client" }, { action: ["generate"] },
  ])("refuses untrusted overrides %# without recording submitted values", async delta => {
    await expect(rotateSecret(scope, { name, action: "generate", ...delta })).rejects.toThrow(RecoveryError);
    const state = await getRecovery(scope);
    expect(state.rotations).toHaveLength(0);
    expect(state.audit).toHaveLength(0);
  });
});

describe("audit integrity and filtering", () => {
  it("authenticates the complete trail before applying a case-insensitive filter", async () => {
    await rotate("generate");
    await rotate("dual-key");
    const result = await getRecovery(scope, { query: "signing", action: "rotation.generate", outcome: "success" });
    expect(result.auditIntact).toBe(true);
    expect(result.audit).toHaveLength(1);
    expect(result.audit[0]).toMatchObject({ sequence: 1, actor: scope, target: name, metadata: { version: 1 } });
    await changeRecovery(scope, state => { state.trail.events[1].metadata.version = 100; });
    expect(await getRecovery(scope, { action: "rotation.generate" })).toMatchObject({ auditIntact: false, audit: [] });
    await expect(rotate("verify")).rejects.toThrow(RecoveryError);
    await expect(signManaged(scope, name, data)).rejects.toThrow(RecoveryError);
  });

  it("detects edits, reordering, cross-account copies and truncation", () => {
    const trail = emptyTrail();
    const metadata = { version: 1, accessToken: master, password: master };
    for (let i = 0; i < 2; i++) {
      appendEvent(scope, trail, { action: "rotation.generate", outcome: "success", target: name, metadata });
    }
    expect(JSON.stringify(trail)).not.toContain(master);
    expect(auditValid(scope, trail)).toBe(true);
    expect(auditValid("other", trail)).toBe(false);
    for (const modify of [
      (t: AuditTrail) => t.events.reverse(),
      (t: AuditTrail) => t.events.pop(),
      (t: AuditTrail) => t.events.shift(),
      (t: AuditTrail) => { t.events[0].target = "REWRITTEN"; },
      (t: AuditTrail) => { t.events[1].timestamp = new Date(0).toISOString(); },
      (t: AuditTrail) => { t.events[0].hash = "00"; },
    ]) {
      const copy = structuredClone(trail);
      modify(copy);
      expect(auditValid(scope, copy)).toBe(false);
    }
  });

  it("records only a summary of a non-destructive verification", async () => {
    const targetTime = "2026-01-01T00:00:00Z";
    const report = await dryRunRestore(scope, {
      kind: "redis", targetTime, availableBytes: 1000,
      chain: [{
        type: "snapshot", id: "private-backup-id", parentId: null, bytes: 10,
        start: targetTime, end: targetTime, sha256: "a".repeat(64), observedSha256: master,
      }],
    });
    expect(report).toMatchObject({ ready: false, dryRun: true });
    const snapshot = await getRecovery(scope);
    expect(snapshot.audit[0]).toMatchObject({
      action: "restore.verify", outcome: "failure", metadata: { kind: "redis", count: 1 },
    });
    expect(snapshot.schedules).toHaveLength(0);
    expect(JSON.stringify([report, snapshot])).not.toMatch(/private-backup-id|rotation-test-private/);
  });
});
