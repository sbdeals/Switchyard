import "server-only";
import { readState, updateState } from "@/lib/platform/state";
import { auditValid, emptyTrail, type AuditTrail } from "./audit";
import type { KeyRing } from "./rotation";
import type { BackupSchedule } from "./types";
import { check } from "./validation";

export const RECOVERY_NAMESPACE = "dr-backups";

export interface ScheduleEntry {
  schedule: BackupSchedule;
  copies: NonNullable<BackupSchedule["latest"]>[];
  pendingRemoval?: string[];
  lease?: { runId: string; expires: number };
}

interface RecoveryState {
  schedules: ScheduleEntry[];
  keys: KeyRing[];
  trail: AuditTrail;
}

function initial(): RecoveryState {
  return { schedules: [], keys: [], trail: emptyTrail() };
}

export function readRecovery(scope: string) {
  return readState(RECOVERY_NAMESPACE, scope, initial);
}

export function changeRecovery<T>(scope: string, fn: (state: RecoveryState) => T) {
  return updateState(RECOVERY_NAMESPACE, scope, initial, state => {
    check(auditValid(scope, state.trail), "Audit verification failed. Review the stored audit trail.");
    return fn(state);
  });
}
