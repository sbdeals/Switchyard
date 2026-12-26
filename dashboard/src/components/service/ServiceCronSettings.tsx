"use client";

import { useEffect, useState, useTransition } from "react";
import { useDirtyGuard } from "@/components/DirtyGuard";
import { apiFetch, ApiError } from "@/lib/api-client";
import type { Application } from "@/lib/dokploy";
import { describeServiceCron, INVALID_SERVICE_CRON, nextServiceCronRuns, validateServiceCron } from "@/lib/service-cron";
import { Field, inputCls, SaveRow, useSavedFlash } from "./primitives";

interface CronSettings {
  cronSchedule: string | null;
  commandChanged: boolean;
  paused: boolean;
}

function RunPreview({ expression }: { expression: string }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setTimeout(() => setNow(new Date()), 60_000 - (now.getTime() % 60_000));
    return () => clearTimeout(timer);
  }, [now]);
  return (
    <div className="space-y-1 text-xs text-[var(--color-fg-muted)]">
      <p aria-live="polite">{describeServiceCron(expression)}</p>
      <table className="w-full text-left text-[11px] tabular-nums">
        <thead className="text-[var(--color-fg-subtle)]">
          <tr><th scope="col">Next runs (UTC)</th><th scope="col">Local time</th></tr>
        </thead>
        <tbody>
          {nextServiceCronRuns(expression, now).map(({ utc, local }) => (
            <tr key={utc}>
              <td className="pr-2"><time dateTime={utc}>{utc.slice(0, 16).replace("T", " ")}</time></td>
              <td><time dateTime={utc}>{local}</time></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ServiceCronSettings({ app }: { app: Application }) {
  const [current, setCurrent] = useState<CronSettings | null>(null);
  const [draft, setDraft] = useState("");
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [saved, flashSaved] = useSavedFlash();
  const expression = draft.trim();
  const valid = !expression || validateServiceCron(expression);
  const dirty = current !== null && expression !== (current.cronSchedule ?? "");
  useDirtyGuard("Service cron", dirty);

  function request(operation: "read" | "save") {
    setError(null);
    start(async () => {
      try {
        const response = await apiFetch("/api/services/cron", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            applicationId: app.id, operation,
            ...(operation === "save" && { cronSchedule: expression || null, previous: current?.cronSchedule }),
          }),
        });
        const settings: CronSettings = await response.json();
        setCurrent(settings);
        setDraft(settings.cronSchedule ?? "");
        if (operation === "save") flashSaved();
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "Could not reach the service cron. Try again.");
      }
    });
  }

  return (
    <details
      className="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-4"
      onToggle={event => {
        setOpen(event.currentTarget.open);
        if (event.currentTarget.open && !current && !pending) request("read");
      }}
    >
      <summary className="cursor-pointer text-sm font-semibold">
        Service cron
        {dirty && <span className="ml-2 text-xs font-normal text-[var(--color-brand)]">Unsaved</span>}
      </summary>
      <div className="mt-3 space-y-3 text-xs text-[var(--color-fg-muted)]">
        {!current ? (
          error ? <p role="alert" className="text-[var(--color-danger)]">{error}</p> : <p role="status">Loading schedule…</p>
        ) : current.paused ? (
          <p>Service cron is paused. Resume or remove it in Schedules.</p>
        ) : (
          <>
            <p>
              Saving copies the start command from Build into Schedules. Dokploy runs it with
              {" "}<code>sh</code> inside the running container. Use a command that exits after each run.
            </p>
            {current.commandChanged && <p>The scheduled command differs from the current start command. Save to replace it.</p>}
            <Field label="Cron schedule" hint="UTC · clear to remove">
              <input
                className={`${inputCls} font-mono`}
                autoComplete="off"
                spellCheck={false}
                placeholder="0 3 * * 1-5"
                maxLength={256}
                aria-invalid={!valid}
                value={draft}
                disabled={pending}
                onChange={event => { setDraft(event.target.value); setError(null); }}
              />
            </Field>
            {open && valid && expression && <RunPreview expression={expression} />}
            <SaveRow
              label={expression || !current.cronSchedule ? "Save schedule" : "Remove schedule"}
              saving={pending}
              saved={saved}
              error={valid ? error : INVALID_SERVICE_CRON}
              disabled={!valid || (!dirty && !current.commandChanged)}
              onSave={() => request("save")}
            />
          </>
        )}
      </div>
    </details>
  );
}
