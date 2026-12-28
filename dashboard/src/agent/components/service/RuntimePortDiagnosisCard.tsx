"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/agent/lib/api-client";
import { applyDetectedApplicationPortAction } from "@/agent/lib/client-actions";
import type { ApplicationPortDiagnosis } from "@/agent/lib/runtime-port-diagnosis";
import { useWork } from "@/agent/components/use-work";

export function RuntimePortDiagnosisCard({ applicationId, domainRevision, domainHosts }: {
  applicationId: string;
  domainRevision: string;
  domainHosts?: Record<string, string>;
}) {
  const [diagnoses, setDiagnoses] = useState<ApplicationPortDiagnosis[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [pending, start] = useWork();

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const response = await apiFetch(
          `/api/agent/services/port-diagnosis?applicationId=${encodeURIComponent(applicationId)}`,
          { signal: controller.signal, cache: "no-store" },
        );
        const data = await response.json() as { diagnoses: ApplicationPortDiagnosis[] };
        if (!controller.signal.aborted) setDiagnoses(data.diagnoses);
      } catch {
        if (!controller.signal.aborted) setDiagnoses([]);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => { void load(); }, 15_000);
      }
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [applicationId, domainRevision]);

  function apply(diagnosis: ApplicationPortDiagnosis) {
    setError(null);
    setSaved(false);
    start(async () => {
      try {
        const result = await applyDetectedApplicationPortAction(applicationId, diagnosis.domainId, diagnosis.listeningPort, diagnosis.routedPort);
        if (!result.ok) { setError(result.error); return; }
        setDiagnoses((current) => current.filter((item) => item.domainId !== diagnosis.domainId));
        setSaved(true);
      } catch {
        setError("Could not update the domain port. Try again.");
      }
    });
  }

  if (!diagnoses.length && !saved && !error) return null;
  return (
    <div className="mb-5 space-y-3">
      {diagnoses.map((diagnosis) => (
        <RuntimePortDiagnosisDetails key={diagnosis.domainId} diagnosis={diagnosis} host={domainHosts?.[diagnosis.domainId]} pending={pending} onApply={() => apply(diagnosis)} />
      ))}
      {error && <p role="alert" className="text-xs text-[var(--color-danger)]">{error}</p>}
      {saved && <p role="status" className="text-xs text-[var(--color-fg-muted)]">Domain port updated. Refresh your app URL to verify it. Any Switchyard-provided PORT will be used on the next deploy.</p>}
    </div>
  );
}

export function RuntimePortDiagnosisDetails({ diagnosis, host, pending, onApply }: {
  diagnosis: ApplicationPortDiagnosis;
  host?: string;
  pending: boolean;
  onApply: () => void;
}) {
  return (
    <section aria-label="Runtime port diagnosis" className="space-y-3 rounded-lg border border-[var(--color-danger)]/30 bg-[var(--color-bg-elevated)] p-3">
      <h3 className="text-sm font-semibold">Port mismatch</h3>
      {host && <p className="break-all font-mono text-xs text-[var(--color-fg-muted)]">{host}</p>}
      <p className="text-sm font-medium">{diagnosis.evidence === "sockets" ? "App is listening on" : "App logs report listening on"} {diagnosis.listeningPort}, but the URL routes to {diagnosis.routedPort}.</p>
      <p className="text-xs leading-relaxed text-[var(--color-fg-muted)]">A port mismatch can cause a 502. Confirm this port serves your public app and accepts container traffic, such as by listening on 0.0.0.0. Changing the primary URL also updates enabled aliases that share its Switchyard-provided PORT.</p>
      <button type="button" disabled={pending} onClick={onApply} className="text-xs font-semibold text-[var(--color-brand)] hover:underline disabled:opacity-50">
        {pending ? "Updating port…" : `Use port ${diagnosis.listeningPort}`}
      </button>
    </section>
  );
}
