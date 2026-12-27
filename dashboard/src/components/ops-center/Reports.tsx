import { useState, type FormEvent } from "react";
import { BellRing, Copy, FileText } from "lucide-react";
import type { DailyDigest, OpsAction, OpsOverview } from "@/lib/ops-center/model";

export function Goals({ alerts, budgets, busy, onChange }: Pick<OpsOverview, "alerts" | "budgets"> & {
  busy: boolean;
  onChange: (action: Exclude<OpsAction, { action: "playbook" }>) => void;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    onChange({ action: "budgets", budgets: {
      uptimePct: Number(data.get("uptimePct")),
      latencyMs: Number(data.get("latencyMs")),
      errorPct: Number(data.get("errorPct")),
    } });
  }
  return (
    <section aria-label="Service goals" className="sy-card space-y-4 text-sm">
      <h2 className="flex flex-wrap items-center gap-2 text-base font-semibold">
        <BellRing className="size-4" aria-hidden="true" />
        Goal alerts
        <span className="sy-muted ml-auto text-sm font-normal">{alerts.filter((alert) => !alert.acknowledged).length} open</span>
      </h2>
      {alerts.length === 0 ? <p className="sy-muted">No missed goals in the available measurements.</p> : (
        <>
          <ul className="space-y-4">
            {alerts.map((alert) => (
              <li key={alert.id} className="space-y-1 [overflow-wrap:anywhere]">
                <p className="font-semibold">{alert.name}</p>
                <p className="sy-muted">{alert.message}</p>
                {alert.acknowledged ? <p className="font-medium">Acknowledged</p> : (
                  <button type="button" className="sy-button" disabled={busy}
                    aria-label={`Acknowledge ${alert.name}. ${alert.message}`}
                    onClick={() => onChange({ action: "acknowledge", alertId: alert.id })}>
                    Acknowledge
                  </button>
                )}
              </li>
            ))}
          </ul>
          <p className="sy-muted">Acknowledgments reset at midnight UTC.</p>
        </>
      )}
      <details className="border-t border-[var(--color-border-strong)] pt-3">
        <summary className="w-fit cursor-pointer font-medium">Edit service goals</summary>
        <form className="mt-3 space-y-3" onSubmit={submit} key={JSON.stringify(budgets)}>
          <label className="sy-label">
            Minimum checks passed (%)
            <input className="sy-field" type="number" name="uptimePct" min="0.000001" max="100" step="any"
              defaultValue={budgets.uptimePct} required disabled={busy} />
          </label>
          <label className="sy-label">
            Maximum response time (ms)
            <input className="sy-field" type="number" name="latencyMs" min="1" max="60000" step="1"
              defaultValue={budgets.latencyMs} required disabled={busy} />
          </label>
          <label className="sy-label">
            Maximum failed requests (%)
            <input className="sy-field" type="number" name="errorPct" min="0" max="100" step="any"
              defaultValue={budgets.errorPct} required disabled={busy} />
          </label>
          <p className="sy-muted">Saving applies to every service and resets acknowledgments.</p>
          <button className="sy-primary" type="submit" disabled={busy}>Save goals</button>
        </form>
      </details>
    </section>
  );
}

export function Digest({ digest }: { digest: DailyDigest }) {
  const [markdown, setMarkdown] = useState(false);
  const [feedback, setFeedback] = useState("");
  const report = markdown ? digest.markdown : digest.text;

  async function copy() {
    try {
      await navigator.clipboard.writeText(report);
      setFeedback(markdown ? "Markdown copied." : "Plain text copied.");
    } catch {
      setFeedback("Select the report and copy it manually.");
    }
  }

  return (
    <section aria-label="Daily digest" className="sy-card space-y-3 text-sm">
      <h2 className="flex flex-wrap items-center gap-2 text-base font-semibold">
        <FileText className="size-4" aria-hidden="true" />
        Daily digest
        <span className="sy-muted ml-auto text-sm font-normal">{digest.date} UTC</span>
      </h2>
      <p>{digest.summary}</p>
      <label className="sy-label">
        Report format
        <select className="sy-field" value={markdown ? "markdown" : "text"}
          onChange={(event) => { setMarkdown(event.target.value === "markdown"); setFeedback(""); }}>
          <option value="text">Plain text</option>
          <option value="markdown">Markdown</option>
        </select>
      </label>
      <textarea className="sy-field resize-y" aria-label="Digest preview" rows={7} readOnly value={report} />
      <button type="button" className="sy-button" onClick={copy}>
        <Copy className="size-4" aria-hidden="true" /> Copy digest
      </button>
      <p role="status" className="sy-muted empty:hidden">{feedback}</p>
    </section>
  );
}
