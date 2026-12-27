import { useState } from "react";
import { CalendarClock, Check, KeyRound, Mail, Webhook } from "lucide-react";
import { useDensity } from "@/components/platform/Density";
import { validateCron } from "@/lib/platform/cron";
import type { Trigger, Workflow } from "@/lib/workflows/types";

const triggers = [
  { type: "cron", name: "Schedule", Icon: CalendarClock },
  { type: "webhook", name: "Webhook", Icon: Webhook },
  { type: "email", name: "Email forward", Icon: Mail },
] as const;

const schedules = [
  { expression: "0 9 * * 1-5", label: "Weekdays at 09:00 UTC" },
  { expression: "0 9 * * *", label: "Every day at 09:00 UTC" },
  { expression: "0 9 * * 1", label: "Mondays at 09:00 UTC" },
  { expression: "0 * * * *", label: "Every hour, on the hour" },
];

export function scheduleLabel(expression: string) {
  return schedules.find(item => item.expression === expression)?.label;
}

function Schedule({ expression, change }: { expression: string; change: (value: string) => void }) {
  const { mode } = useDensity();
  const [custom, setCustom] = useState(false);
  const preset = !custom && scheduleLabel(expression);
  const valid = validateCron(expression);
  return (
    <>
      {mode === "simple" && (
        <label className="sy-label">How often?
          <select className="sy-field" value={preset ? expression : ""} onChange={e => {
            const value = e.target.value;
            setCustom(!value);
            // Opening the advanced field preserves the current schedule.
            if (value) change(value);
          }}>
            {schedules.map(item => <option key={item.expression} value={item.expression}>{item.label}</option>)}
            <option value="">Custom schedule (advanced)</option>
          </select>
        </label>
      )}
      {(mode === "pro" || !preset) && (
        <div className="sy-enter space-y-2">
          <label className="sy-label">Cron schedule in UTC
            <input className="sy-field font-mono" value={expression} maxLength={256}
              aria-invalid={!valid} aria-describedby="schedule-help"
              onChange={e => { setCustom(true); change(e.target.value); }} />
          </label>
          <p className="sy-muted" id="schedule-help">
            {!valid && "Check the five schedule fields. "}
            Minute, hour, day, month, weekday. Use <code>0 9 * * 1-5</code> for weekdays at 09:00 UTC.
          </p>
        </div>
      )}
    </>
  );
}

export function TriggerEditor({ trigger, change }: { trigger: Trigger; change: (trigger: Trigger) => void }) {
  return (
    <fieldset className="min-w-0 space-y-3">
      <legend className="mb-2 font-semibold">Start when</legend>
      <div className="flex flex-wrap gap-2">
        {triggers.map(({ type, name, Icon }) => (
          <button type="button" key={type} aria-pressed={trigger.type === type}
            className={trigger.type === type ? "sy-primary" : "sy-button"}
            onClick={() => {
              if (type === trigger.type) return;
              change(type === "cron" ? { type, expression: schedules[0].expression }
                : type === "email" ? { type, address: "", allowedSenders: [] } : { type });
            }}>
            <Icon size={16} aria-hidden /> {name}
            {trigger.type === type && <Check size={16} aria-hidden />}
          </button>
        ))}
      </div>
      {trigger.type === "cron" ? (
        <Schedule expression={trigger.expression} change={expression => change({ ...trigger, expression })} />
      ) : (
        <>
          {trigger.type === "email" && (
            <>
              <label className="sy-label">Forwarding address
                <input className="sy-field" type="email" value={trigger.address} maxLength={254}
                  onChange={e => change({ ...trigger, address: e.target.value })} />
              </label>
              <label className="sy-label">Allowed senders, one address per line (up to 30)
                <textarea className="sy-field" rows={3} value={trigger.allowedSenders.join("\n")}
                  onChange={e => change({ ...trigger, allowedSenders: e.target.value.split("\n") })} />
              </label>
            </>
          )}
          <p className="sy-muted">Save to see the delivery address and set your sender’s signing key. New endpoints start with a private random key.</p>
        </>
      )}
    </fieldset>
  );
}

export function WebhookSetup({ workflow, scope, rotate }: {
  workflow: Workflow;
  scope: string;
  rotate: (secret: string) => void;
}) {
  const [secret, setSecret] = useState("");
  const [copy, setCopy] = useState("");
  const path = `/api/workflows/${workflow.id}/webhook?scope=${scope}`;
  return (
    <section className="space-y-3" aria-label="Signed deliveries">
      <h3 className="font-semibold">{workflow.trigger.type === "email" ? "Email forward" : "Webhook"} · Key version {workflow.keyVersion}</h3>
      <code className="block break-all rounded-lg bg-code-bg p-3 text-xs">{path}</code>
      <button className="sy-button" type="button" onClick={async () => {
        try {
          await navigator.clipboard.writeText(new URL(path, window.location.origin).href);
          setCopy("Delivery URL copied.");
        } catch { setCopy("Copy the path above and add your dashboard address."); }
      }}>Copy delivery URL</button>
      <span className="ml-2 sy-muted" role="status">{copy}</span>
      <details>
        <summary className="cursor-pointer font-medium">How to sign a delivery</summary>
        <ol className="mt-2 list-decimal space-y-2 pl-5 text-sm break-words">
          {workflow.trigger.type === "email" && <li>Have your forwarder verify the sender first. Include the sender in <code>from</code> and the forwarding address in <code>to</code>.</li>}
          <li>POST raw JSON with <code>Content-Type: application/json</code> from your server. Omit browser headers and cookies.</li>
          <li>Set <code>x-switchyard-timestamp</code> to Unix seconds within five minutes of delivery.</li>
          <li>Sign the following text with HMAC-SHA256 using your shared key. Replace the first and last fields with the timestamp and exact JSON body.
            <code className="my-2 block break-all">timestamp.{scope}.{workflow.id}.rawBody</code>
            Set <code>x-switchyard-signature</code> to <code>sha256=</code> followed by the lowercase hexadecimal signature.</li>
        </ol>
      </details>
      <label className="sy-label">New shared signing key
        <input type="password" className="sy-field" autoComplete="new-password" value={secret} maxLength={128}
          onChange={e => setSecret(e.target.value)} aria-describedby="signing-key-help" />
      </label>
      <p className="sy-muted" id="signing-key-help">Generate a random key in your password manager using 32 to 128 letters, digits, underscores or hyphens. Keep a copy for the sender.</p>
      <button type="button" className="sy-button" disabled={!/^[a-zA-Z0-9_-]{32,128}$/.test(secret)} onClick={() => {
        if (!window.confirm("Replace the signing key now? Deliveries using the previous key will be rejected.")) return;
        rotate(secret);
        setSecret("");
      }}><KeyRound size={16} aria-hidden /> Rotate signing key</button>
    </section>
  );
}
