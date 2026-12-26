import { ShieldCheck } from "lucide-react";
import { useState } from "react";
import type { AuditAction, AuditEvent, AuditFilter } from "@/lib/dr-backups/types";

const labels: Record<AuditAction, string> = {
  "schedule.save": "Save schedule",
  "schedule.remove": "Remove schedule",
  "backup.run": "Run backup",
  "restore.verify": "Verify restore",
  "rotation.generate": "Generate key",
  "rotation.dual-key": "Enable both keys",
  "rotation.verify": "Verify key",
  "rotation.cutover": "Switch keys",
  "rotation.revoke": "Revoke old key",
};

// Keep the search text out of URLs, access logs and browser history.
export function filterAudit(events: AuditEvent[], { query, action, outcome }: AuditFilter) {
  const needle = query?.trim().toLowerCase();
  return events.filter((entry) =>
    (!action || entry.action === action) &&
    (!outcome || entry.outcome === outcome) &&
    (!needle || [entry.actor, entry.target, entry.timestamp, entry.action, labels[entry.action], entry.metadata.kind]
      .some((value) => value?.toLowerCase().includes(needle))));
}

export function AuditLog({ audit, intact }: { audit: AuditEvent[]; intact: boolean }) {
  const [query, setQuery] = useState("");
  const [action, setAction] = useState("");
  const [outcome, setOutcome] = useState("");
  const events = filterAudit(audit, { query, action, outcome });
  return (
    <section className="sy-card space-y-4" aria-labelledby="audit-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="audit-title" className="flex items-center gap-2 text-lg font-semibold">
          <ShieldCheck aria-hidden="true" size={19} /> Security audit log
        </h2>
        <span className={intact ? "text-[var(--color-ok)]" : "text-[var(--color-danger)]"}>
          {intact ? "Event chain verified" : "Could not verify the event chain"}
        </span>
      </div>
      {intact && (
        <>
          <div className="grid gap-3 sm:grid-cols-[2fr_1fr_1fr]">
            <label><span className="sy-label">Search events</span>
              <input className="sy-field" type="search" value={query} maxLength={128} autoComplete="off"
                placeholder="Actor, target or date" onChange={(e) => setQuery(e.target.value)} />
            </label>
            <label><span className="sy-label">Action</span>
              <select className="sy-field" value={action} onChange={(e) => setAction(e.target.value)}>
                <option value="">All actions</option>
                {Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            <label><span className="sy-label">Outcome</span>
              <select className="sy-field" value={outcome} onChange={(e) => setOutcome(e.target.value)}>
                <option value="">All outcomes</option>
                <option value="success">Success</option>
                <option value="failure">Failure</option>
              </select>
            </label>
          </div>
          <p role="status" className="sy-muted">
            {!audit.length ? "Your first schedule, restore check or key change will appear here."
              : !events.length ? "No events match these filters."
              : `Showing ${events.length} of ${audit.length} recent events.`}
          </p>
          {audit.length > 0 && !events.length && (
            <button className="sy-button" type="button" onClick={() => {
              setQuery("");
              setAction("");
              setOutcome("");
            }}>Clear filters</button>
          )}
          {events.length > 0 && (
            <div className="max-h-96 overflow-auto" tabIndex={0} role="region" aria-label="Security events">
              <table className="w-full text-left text-sm">
                <caption className="sr-only">Recovery activity, newest first</caption>
                <thead className="sticky top-0 bg-[var(--color-surface)]">
                  <tr>{["Time (UTC)", "Action", "Target", "Outcome", "Actor and proof"].map((title) => (
                    <th key={title} scope="col" className="py-2 pr-4">{title}</th>
                  ))}</tr>
                </thead>
                <tbody>
                  {events.map((event) => (
                    <tr key={event.sequence} className="border-t border-[var(--color-border-strong)] align-top">
                      <td className="py-3 pr-4 whitespace-nowrap"><time dateTime={event.timestamp}>{event.timestamp}</time></td>
                      <td className="py-3 pr-4">{labels[event.action]}</td>
                      <td className="max-w-60 py-3 pr-4 break-all">{event.target}</td>
                      <td className="py-3 pr-4">{event.outcome}</td>
                      <td className="min-w-44 py-3">
                        <details className="max-w-64 break-all font-mono text-xs">
                          <summary className="cursor-pointer">Actor {event.actor.slice(0, 10)}…</summary>
                          <p>Actor {event.actor}</p>
                          <p>Event #{event.sequence} · {event.hash}</p>
                          <p>Previous {event.previousHash}</p>
                          {event.metadata.kind && <p>Type {event.metadata.kind}</p>}
                          {event.metadata.count !== undefined && <p>Count {event.metadata.count}</p>}
                          {event.metadata.version !== undefined && <p>Version {event.metadata.version}</p>}
                        </details>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}
