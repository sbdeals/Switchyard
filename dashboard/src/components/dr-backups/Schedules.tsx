import { CalendarClock, LockKeyhole } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useDensity } from "@/components/platform/Density";
import type { BackupKind, BackupSchedule, ScheduleInput } from "@/lib/dr-backups/types";
import { validateCron } from "@/lib/platform/cron";

const kinds = { postgres: "Postgres", redis: "Redis", volume: "Docker volume" };
const intervals = [
  ["0 2 * * *", "Daily at 02:00"],
  ["0 * * * *", "Every hour"],
  ["0 2 * * SUN", "Sundays at 02:00"],
];

function ScheduleFrequency({ cron }: { cron: string }) {
  const { mode } = useDensity();
  const preset = intervals.find(([value]) => value === cron);
  if (mode === "pro" || !preset) return <code>{cron}</code>;
  return <span>{preset[1]} UTC</span>;
}

export function BackupKindField({ kind, change, fixed }: {
  kind: BackupKind; change: (value: BackupKind) => void; fixed?: boolean;
}) {
  return (
    <label><span className="sy-label">Backup type</span>
      <select className="sy-field" value={kind} disabled={fixed} onChange={(e) => change(e.target.value as BackupKind)}>
        {Object.entries(kinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
    </label>
  );
}

export function scheduleInput({ id, kind, target, cron, keep, enabled }: BackupSchedule): ScheduleInput {
  return { id, kind, target, cron, keep, enabled };
}

type Save = (input: ScheduleInput) => Promise<boolean>;

function ScheduleForm({ schedule, defaultKind, submit, cancel }: {
  schedule?: BackupSchedule; defaultKind: BackupKind; submit: Save; cancel?: () => void;
}) {
  // Changing the preset must never retarget an existing schedule or a named draft.
  const [draftKind, setDraftKind] = useState<BackupKind>();
  const kind = schedule?.kind ?? draftKind ?? defaultKind;
  const [cron, setCron] = useState(schedule?.cron ?? intervals[0][0]);
  const [custom, setCustom] = useState(!intervals.some(([value]) => value === cron));
  const valid = validateCron(cron);
  const cronHint = useId();
  return (
    <form className="space-y-3" onSubmit={async (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      const fields = new FormData(form);
      if (!valid) return;
      const saved = await submit({
        id: schedule?.id, kind, target: schedule?.target ?? String(fields.get("target")).trim(),
        cron, keep: Number(fields.get("keep")), enabled: fields.has("enabled"),
      });
      if (!saved) return;
      if (schedule) cancel?.();
      else {
        const field = form.elements.namedItem("target");
        if (field instanceof HTMLInputElement) field.value = "";
        setDraftKind(undefined);
      }
    }}>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[1fr_1.5fr_1fr_1fr]">
        <BackupKindField kind={kind} change={setDraftKind} fixed={!!schedule} />
        <label><span className="sy-label">Service or volume name</span>
          <input className="sy-field" name="target" autoComplete="off" placeholder={kind === "volume" ? "uploads" : "orders-db"} required maxLength={96}
            onChange={() => setDraftKind(kind)}
            defaultValue={schedule?.target} readOnly={!!schedule} pattern="[A-Za-z0-9][A-Za-z0-9_.\-]{0,95}" />
        </label>
        <label><span className="sy-label">Frequency (UTC)</span>
          <select className="sy-field" value={custom ? "custom" : cron} onChange={(e) => {
            setCustom(e.target.value === "custom");
            if (e.target.value !== "custom") setCron(e.target.value);
          }}>
            {intervals.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            <option value="custom">Custom schedule</option>
          </select>
        </label>
        <label><span className="sy-label">Copies to keep</span>
          <input className="sy-field" type="number" name="keep" min={1} max={100} required defaultValue={schedule?.keep ?? 7} />
        </label>
      </div>
      {custom && (
        <label className="block"><span className="sy-label">Cron expression</span>
          <input className="sy-field font-mono" required value={cron} maxLength={256} aria-invalid={!valid} aria-describedby={cronHint}
            onChange={(e) => setCron(e.target.value)} />
          <span id={cronHint} role="status" className={valid ? "sy-muted" : "text-[var(--color-danger)]"}>
            {valid ? "Minute, hour, day, month and weekday in UTC." : "Enter five valid fields, for example 30 1 * * MON."}
          </span>
        </label>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <label className="inline-flex items-center gap-2"><input name="enabled" type="checkbox" defaultChecked={schedule?.enabled ?? true} /> Enable schedule</label>
        <button type="submit" className="sy-primary" disabled={!valid}>{schedule ? "Save changes" : "Add schedule"}</button>
        {cancel && <button className="sy-button" type="button" onClick={cancel}>Cancel</button>}
      </div>
    </form>
  );
}

export function Schedules({ schedules, scope, save, remove, defaultKind = "postgres" }: {
  schedules: BackupSchedule[]; scope: string; save: Save; remove: (id: string) => Promise<boolean>; defaultKind?: BackupKind;
}) {
  const [edit, setEdit] = useState<string>();
  const selected = schedules.find((s) => s.id === edit);
  const editor = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (editor.current) editor.current.focus();
    else {
      opener.current?.focus();
      opener.current = null;
    }
  }, [selected?.id]);
  return (
    <section aria-labelledby="schedule-title" className="sy-card space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="schedule-title" className="inline-flex items-center gap-2 text-lg font-semibold">
          <CalendarClock aria-hidden="true" size={19} /> Backup schedules
        </h2>
        <span className="sy-muted inline-flex items-center gap-1.5 text-xs">
          <LockKeyhole aria-hidden="true" size={14} /> Encryption and file checks
        </span>
      </div>
      {!schedules.length && (
        <p className="text-sm">Choose what to back up, how often to save it and how many copies to keep.</p>
      )}
      <details className="sy-muted">
        <summary className="cursor-pointer">Set up storage with your administrator before enabling backups</summary>
        <p className="mt-2">Ask your administrator to register this account, backup type and exact target name on the server. Unregistered targets will fail.</p>
        <p>Account scope for setup <code className="select-all break-all">{scope}</code></p>
        <p>AES-256-GCM encryption · SHA-256 verification</p>
      </details>
      {selected && <h3 ref={editor} tabIndex={-1} className="break-all font-medium">Editing {selected.target}</h3>}
      <ScheduleForm key={selected?.id ?? "new"} schedule={selected} defaultKind={defaultKind} submit={save} cancel={selected ? () => setEdit(undefined) : undefined} />
      {schedules.map((s) => (
        <article key={s.id} className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--color-border-strong)] pt-4">
          <div className="min-w-0 space-y-1">
            <h3 className="break-all font-medium">{s.target} · {kinds[s.kind]}</h3>
            <p className="sy-muted">{s.enabled ? "Enabled" : "Paused"} · {s.status} · {s.retained} of {s.keep} copies kept · <ScheduleFrequency cron={s.cron} /></p>
            <p className="sy-muted text-xs">Last run {s.lastRun ?? "pending"} · Next run {s.nextRun ?? "unscheduled"}</p>
            {s.status === "failed" && <p className="text-[var(--color-danger)]">Check the registered source, encryption settings and free space.</p>}
            {s.latest && (
              <details className="break-all text-xs">
                <summary className="cursor-pointer">Latest verified copy</summary>
                <p>Archive ID <code>{s.latest.id}</code> · {s.latest.timestamp}</p>
                <p>SHA-256 <code>{s.latest.sha256}</code></p>
              </details>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="sy-button" aria-label={`Edit ${s.target} schedule`} disabled={!!selected || s.status === "running"}
              onClick={(event) => { opener.current = event.currentTarget; setEdit(s.id); }}>Edit</button>
            <button type="button" className="sy-button" aria-label={`${s.enabled ? "Pause" : "Resume"} ${s.target} schedule`}
              disabled={!!selected || s.status === "running"} onClick={() => void save({ ...scheduleInput(s), enabled: !s.enabled })}>
              {s.enabled ? "Pause" : "Resume"}
            </button>
            <button type="button" className="sy-button" aria-label={`Remove ${s.target} schedule`} disabled={!!selected || s.status === "running"}
              onClick={() => { if (window.confirm(`Remove the schedule for ${s.target}? Automatic backups will stop. Existing copies will stay on disk.`)) void remove(s.id); }}>
              Remove
            </button>
          </div>
        </article>
      ))}
    </section>
  );
}
