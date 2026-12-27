import { useId } from "react";

const modes = [
  { id: "everything", label: "Back up Everything" },
  { id: "data", label: "Back up Data only" },
] as const;

export type BackupMode = (typeof modes)[number]["id"];

export function BackupModePicker({ mode, change }: {
  mode: BackupMode;
  change: (mode: BackupMode) => void;
}) {
  const group = useId();
  return (
    <div className="sy-card space-y-3">
      <fieldset className="min-w-0" aria-describedby={group + "-scope"}>
        <legend className="mb-3 font-semibold">Backup mode</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {modes.map(({ id, label }) => (
            <label key={id} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border border-border-control px-3 py-2 font-medium hover:bg-surface-hover has-checked:border-brand has-checked:bg-brand-soft motion-safe:transition-colors">
              <input className="size-4 shrink-0 accent-brand" type="radio" name={group} value={id}
                checked={mode === id} onChange={() => change(id)} />
              {label}
              {id === "everything" && <span className="ml-auto text-right text-xs text-fg-muted">Needs extra setup</span>}
            </label>
          ))}
        </div>
      </fieldset>
      <p id={group + "-scope"} className="sy-muted" aria-live="polite">
        {mode === "everything"
          ? "New schedules start with a file volume. Switchyard only schedules databases and volumes. Back up app settings, environment variables, workflows and logs separately."
          : "New schedules start with a database. Choose one database or file volume per schedule. Switchyard copies the entire source, including any settings or logs stored there."}
      </p>
      <details>
        <summary className="w-fit font-medium">What does this store?</summary>
        <dl className="mt-3 grid gap-4 border-t border-border pt-3 sm:grid-cols-2">
          <div>
            <dt className="font-medium">Everything</dt>
            <dd className="sy-muted mt-1">A full backup includes databases, file storage (volumes), app configuration, environment variables, workflows and full logs. Set up separate copies for anything outside the scheduled sources.</dd>
          </div>
          <div>
            <dt className="font-medium">Data only</dt>
            <dd className="sy-muted mt-1">Keep just your core databases and file storage (volumes). Skipping logs and app settings you can rebuild usually makes backups smaller and faster.</dd>
          </div>
        </dl>
      </details>
    </div>
  );
}
