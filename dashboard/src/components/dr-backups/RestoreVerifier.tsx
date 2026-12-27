import { History, Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { BackupKind, BackupSegment, RestoreInput, RestoreReport } from "@/lib/dr-backups/types";
import { BackupKindField } from "./Schedules";

// datetime-local is a wall clock. Treat it as UTC regardless of the browser's zone.
export function restoreInput(kind: BackupKind, count: number, fields: FormData): RestoreInput {
  const text = (key: string) => String(fields.get(key)).trim();
  const utc = (key: string) => new Date(`${text(key)}Z`).toISOString();
  const chain = Array.from({ length: count }, (_, i): BackupSegment => ({
    type: i === 0 ? "snapshot" : kind === "postgres" ? "wal" : "incremental",
    id: text(`id-${i}`),
    parentId: i === 0 ? null : text(`parent-${i}`),
    start: utc(`start-${i}`),
    end: utc(`end-${i}`),
    bytes: Number(text(`bytes-${i}`)),
    sha256: text(`manifest-${i}`),
    observedSha256: text(`scan-${i}`),
  }));
  return { kind, chain, targetTime: utc("target"), availableBytes: Number(text("available")) };
}

function DateField({ name, label }: { name: string; label: string }) {
  return (
    <label className="min-w-0"><span className="sy-label">{label} (UTC)</span>
      <input required type="datetime-local" step="0.001" name={name} className="sy-field min-w-0 max-w-full" />
    </label>
  );
}

function Part({ index, kind }: { index: number; kind: BackupKind }) {
  const title = index === 0 ? "Base snapshot" : kind === "postgres" ? `Postgres log (WAL) ${index}` : `Incremental copy ${index}`;
  return (
    <fieldset className="min-w-0 space-y-3 rounded-lg border border-[var(--color-border-strong)] p-3">
      <legend className="px-1 font-medium">{title}</legend>
      <div className="grid gap-3 sm:grid-cols-2">
        <label><span className="sy-label">Part ID</span>
          <input className="sy-field" name={`id-${index}`} required maxLength={96} autoComplete="off" />
        </label>
        {index > 0 && (
          <label><span className="sy-label">Previous ID in manifest</span>
            <input className="sy-field" name={`parent-${index}`} required maxLength={96} autoComplete="off" />
          </label>
        )}
        <label><span className="sy-label">Uncompressed bytes</span>
          <input className="sy-field" name={`bytes-${index}`} required type="number" min={1} />
        </label>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <DateField name={`start-${index}`} label="Start" />
        <DateField name={`end-${index}`} label="End" />
      </div>
      {(["manifest", "scan"] as const).map((source) => (
        <label key={source} className="block">
          <span className="sy-label">{source === "manifest" ? "Original SHA-256" : "Fresh scan SHA-256"}</span>
          <input name={`${source}-${index}`} className="sy-field font-mono" autoComplete="off" spellCheck={false}
            required pattern="[a-fA-F0-9]{64}" title="Enter the 64 hexadecimal digits of the checksum." />
        </label>
      ))}
    </fieldset>
  );
}

export function RestoreVerifier({ report, verify, clear }: {
  report?: RestoreReport; verify: (input: RestoreInput) => Promise<boolean>; clear: () => void;
}) {
  const [kind, setKind] = useState<BackupKind>("postgres");
  const [count, setCount] = useState(1);
  const [invalid, setInvalid] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const previousCount = useRef(count);
  const add = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // New fields appear before the Add button, outside the forward Tab order.
    if (count > previousCount.current) {
      form.current?.querySelector<HTMLInputElement>(`[name="id-${count - 1}"]`)?.focus();
    } else if (count === 1 && previousCount.current > 1) {
      add.current?.focus();
    }
    previousCount.current = count;
  }, [count]);
  function reset() {
    clear();
    setInvalid(false);
  }
  return (
    <section aria-labelledby="restore-title" className="sy-card space-y-3">
      <h2 id="restore-title" className="flex items-center gap-2 text-lg font-semibold">
        <History aria-hidden="true" size={19} /> Point-in-time restore
      </h2>
      <p className="sy-muted">Check a backup plan without restoring data. Enter the manifest details and a fresh SHA-256 scan of each file. Switchyard only compares the values you supply.</p>
      <form ref={form} className="space-y-3" onChange={reset} onSubmit={(e) => {
        e.preventDefault();
        reset();
        try {
          void verify(restoreInput(kind, count, new FormData(e.currentTarget)));
        } catch {
          setInvalid(true);
        }
      }}>
        <div className="grid gap-3 sm:grid-cols-2">
          <BackupKindField kind={kind} change={setKind} />
          <label><span className="sy-label">Free disk space (bytes)</span>
            <input className="sy-field" name="available" type="number" min={0} required />
          </label>
        </div>
        <DateField name="target" label="Restore to" />
        <p className="sy-muted text-xs">{kind === "postgres"
          ? "Choose a time from the completed snapshot through the last continuous log."
          : "Use the exact end time of a snapshot or incremental copy."}</p>
        {Array.from({ length: count }, (_, index) => <Part key={index} index={index} kind={kind} />)}
        <div className="flex flex-wrap gap-2">
          <button ref={add} type="button" className="sy-button" disabled={count >= 512} onClick={() => { reset(); setCount(count + 1); }}>
            <Plus aria-hidden="true" size={15} /> Add {kind === "postgres" ? "log" : "incremental copy"}
          </button>
          {count > 1 && <button type="button" className="sy-button" onClick={() => { reset(); setCount(count - 1); }}>Remove last part</button>}
          <button type="submit" className="sy-primary">Run dry check</button>
        </div>
        {invalid && <p role="alert">Enter valid UTC dates for the restore and each backup part.</p>}
      </form>
      {report && (
        <div role="status" className="space-y-2 rounded-lg bg-[var(--color-bg)] p-3">
          <h3 className="font-semibold">{report.ready ? "Dry run passed" : "Dry run found problems"}</h3>
          <p>{report.segments} parts · {report.requiredBytes.toLocaleString()} bytes needed · {report.availableBytes.toLocaleString()} available</p>
          <ul className="space-y-1">
            {report.checks.map((check) => (
              <li key={check.label}>
                <span className={check.passed ? "text-[var(--color-ok)]" : "text-[var(--color-danger)]"}>
                  {check.passed ? "Passed" : "Failed"} · {check.label}
                </span>{" "}{check.detail}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
