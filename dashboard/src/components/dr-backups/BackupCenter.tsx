"use client";

import { useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { ToolSection } from "@/components/platform/ToolSection";
import { ApiError, apiFetch } from "@/lib/api-client";
import type { RecoverySnapshot, RestoreInput, RestoreReport, RotationInput, ScheduleInput } from "@/lib/dr-backups/types";
import { BackupModePicker, type BackupMode } from "./BackupModePicker";
import { Schedules } from "./Schedules";
import { RestoreVerifier } from "./RestoreVerifier";
import { Rotations } from "./Rotations";
import { AuditLog } from "./AuditLog";

const endpoint = "/api/dr-backups";

async function load(signal?: AbortSignal): Promise<RecoverySnapshot> {
  return (await apiFetch(endpoint, { cache: "no-store", signal, redirect: "error" })).json();
}

interface Payloads {
  schedules: ScheduleInput;
  rotations: RotationInput;
  pitr: RestoreInput;
}

export async function save<P extends keyof Payloads>(path: P, data: Payloads[P]) {
  return apiFetch(`${endpoint}/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
    redirect: "error",
  });
}

function message(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 401) return "Your session expired. Sign in again to manage backups.";
    if (error.status === 403) return "Access denied. Check your account permissions and refresh.";
    if (error.status === 400) return "Check your inputs and refresh before trying again. Requests must fit within 128 KiB.";
  }
  return "Could not confirm the operation. Refresh to check the latest status.";
}

export function BackupCenter() {
  const [snapshot, setSnapshot] = useState<RecoverySnapshot>();
  const [pending, setPending] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [report, setReport] = useState<RestoreReport>();
  const [mode, setMode] = useState<BackupMode>("data");
  const active = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal).then((data) => {
      if (!controller.signal.aborted) setSnapshot(data);
    }).catch((e) => {
      if (!controller.signal.aborted) setError(message(e));
    }).finally(() => {
      if (!controller.signal.aborted) setPending(false);
    });
    return () => controller.abort();
  }, []);

  // Re-read server state after each action, including failed attempts recorded in the audit trail.
  async function perform(request?: () => Promise<unknown>, completed = "") {
    if (pending || active.current || (request && !snapshot?.auditIntact)) return false;
    active.current = true;
    setPending(true);
    setNotice("");
    setError("");
    let failure = "";
    try {
      await request?.();
    } catch (e) {
      failure = message(e);
    }
    try {
      const updated = await load();
      setSnapshot(updated);
      if (updated.scope !== snapshot?.scope || !updated.auditIntact) {
        setReport(undefined);
        return false;
      }
      if (failure) setError(failure);
      else setNotice(completed);
      return !failure;
    } catch (e) {
      setSnapshot(undefined);
      setReport(undefined);
      setError(message(e));
      return false;
    } finally {
      active.current = false;
      setPending(false);
    }
  }

  return (
    <div className="space-y-5 text-sm">
      <ToolSection id="backup-mode" title="Backup mode">
        <BackupModePicker mode={mode} change={setMode} />
      </ToolSection>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status" className="sy-muted">{pending ? "Checking recovery records…" : notice || "All times are in UTC."}</p>
        <button className="sy-button" type="button" disabled={pending} onClick={() => void perform()}>
          <RefreshCw aria-hidden="true" size={15} /> Refresh
        </button>
      </div>
      {error && <p role="alert" className="text-[var(--color-danger)]">{error}</p>}
      {snapshot && (
        <>
          {!snapshot.auditIntact && (
            <p role="alert" className="text-[var(--color-danger)]">Audit verification failed. Ask your administrator to review the stored records before making changes.</p>
          )}
          <fieldset key={snapshot.scope} disabled={pending || !snapshot.auditIntact} className="min-w-0 space-y-5">
            <legend className="sr-only">Recovery controls</legend>
            <ToolSection id="schedules" title="Backup schedules" className="sy-enter">
              <Schedules schedules={snapshot.schedules} scope={snapshot.scope}
                defaultKind={mode === "everything" ? "volume" : "postgres"}
                save={(input) => perform(() => save("schedules", input), "Backup schedule saved.")}
                remove={(id) => perform(() => apiFetch(`${endpoint}/schedules?id=${encodeURIComponent(id)}`, {
                  method: "DELETE", redirect: "error",
                }), "Backup schedule removed.")}
              />
            </ToolSection>
            <div className="grid items-start gap-5 lg:grid-cols-2">
              <ToolSection id="verify" title="Check a restore plan" advanced>
                <RestoreVerifier report={pending ? undefined : report} clear={() => setReport(undefined)}
                  verify={(input) => perform(async () => {
                    setReport(await (await save("pitr", input)).json());
                  }, "Restore check finished. No data was changed.")}
                />
              </ToolSection>
              <ToolSection id="rotations" title="Replace signing keys" advanced>
                <Rotations rotations={snapshot.rotations}
                  advance={(input) => perform(() => save("rotations", input), "Key rotation updated.")}
                />
              </ToolSection>
            </div>
          </fieldset>
          <ToolSection id="audit" title="Review backup and security activity" advanced={snapshot.auditIntact}>
            <AuditLog key={"audit-" + snapshot.scope} audit={snapshot.audit} intact={snapshot.auditIntact} />
          </ToolSection>
        </>
      )}
    </div>
  );
}
