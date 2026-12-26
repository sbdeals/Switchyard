import "server-only";
import { appendEvent, auditValid, searchEvents } from "./audit";
import { verifyRestore } from "./restore";
import { advance, parseRotation, sign, verify } from "./rotation";
import { changeRecovery, readRecovery } from "./state";
import { backupKind, check, RecoveryError } from "./validation";
import type { AuditFilter, RecoverySnapshot, RestoreReport, Rotation } from "./types";

export { RECOVERY_NAMESPACE } from "./state";
export { removeSchedule, runDueBackups, saveSchedule } from "./schedule";
export { RecoveryError } from "./validation";
export type * from "./types";

export async function getRecovery(scope: string, filter: AuditFilter = {}): Promise<RecoverySnapshot> {
  const { schedules, keys, trail } = await readRecovery(scope);
  const auditIntact = auditValid(scope, trail);
  return {
    scope, schedules: schedules.map(entry => entry.schedule), rotations: keys.map(ring => ring.status),
    auditIntact, audit: auditIntact ? searchEvents(trail, filter) : [],
  };
}

export async function dryRunRestore(scope: string, input: unknown): Promise<RestoreReport> {
  const report = verifyRestore(input);
  const kind = backupKind((input as { kind: unknown }).kind);
  await changeRecovery(scope, state => appendEvent(scope, state.trail, {
    action: "restore.verify", target: kind, outcome: report.ready ? "success" : "failure",
    metadata: { kind, count: report.segments },
  }));
  return report;
}

export async function rotateSecret(scope: string, input: unknown): Promise<Rotation> {
  const step = parseRotation(input);
  const result = await changeRecovery(scope, state => {
    const index = state.keys.findIndex(key => key.status.name === step.name);
    const event = { action: `rotation.${step.action}` as const, target: step.name };
    try {
      check(index >= 0 || state.keys.length < 64, "This account already has 64 managed keys.");
      const ring = advance(scope, state.keys[index], step);
      if (index < 0) state.keys.push(ring);
      else state.keys[index] = ring;
      appendEvent(scope, state.trail, {
        ...event, outcome: "success", metadata: { version: ring.status.activeVersion },
      });
      return ring.status;
    } catch (error) {
      if (!(error instanceof RecoveryError)) throw error;
      appendEvent(scope, state.trail, { ...event, outcome: "failure", metadata: {} });
      return null;
    }
  });
  // Reject after commit so the failed attempt remains auditable.
  check(result, "Key rotation could not proceed. Check the current stage and key limit.");
  return result;
}

async function managedKey(scope: string, name: string) {
  const state = await readRecovery(scope);
  const ring = state.keys.find(k => k.status.name === name);
  check(ring && auditValid(scope, state.trail), "Signing key unavailable.");
  return ring;
}

/** Server-only consumers sign through this boundary. No API for exporting key bytes. */
export async function signManaged(scope: string, name: string, data: Uint8Array) {
  return sign(scope, await managedKey(scope, name), data);
}

export async function verifyManaged(scope: string, name: string, data: Uint8Array, signature: string) {
  return verify(scope, await managedKey(scope, name), data, signature);
}
