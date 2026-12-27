import { useEffect, useState } from "react";
import Link from "next/link";
import { Activity, ExternalLink, Globe, Link2 } from "lucide-react";
import { useDensity } from "@/components/platform/Density";
import { ToolSection } from "@/components/platform/ToolSection";
import { serializeDeeplink } from "@/lib/deeplink";
import type {
  DomainChecklist, Monitor, PublisherDomain, PublisherView, RedirectRule,
} from "@/lib/site-publisher/model";
import type { PublisherProps } from "./PublishWizard";

// Until a domain is connected, route these launcher entries to the prerequisite.
export const domainActions = ["domain-check", "preview", "uptime"] as const;

const certificate = {
  disabled: "Enable HTTPS in domain settings",
  pending: "Waiting for DNS",
  issued: "Issued and trusted",
  failed: "Could not verify the certificate",
};

function Checklist({ check }: { check: DomainChecklist }) {
  const simple = useDensity().mode === "simple";
  const { dns } = check;
  const records = [dns.a && "A", dns.aaaa && "AAAA", dns.cname && "CNAME"].filter(Boolean);
  const items = [
    [simple ? "Public address records" : "DNS records", records.join(", ") || "No public records found"],
    ["Server address", dns.matchesServer === null ? "No address to compare" : dns.matchesServer ? "Matches" : "Does not match"],
    [simple ? "Security certificate" : "TLS certificate", certificate[check.certificate]],
    ["Redirect", check.redirect === "none" ? "Skipped" :
      `${check.redirectFrom} to ${check.redirectTo} (${check.redirectReady ? "verified" : "needs attention"})`],
    [simple ? "Require secure connections" : "Strict HTTPS (HSTS)", `${check.hstsEnabled ? "Enabled" : "Off"}. ${check.hstsReady ? "Checks passed" : "Review settings first"}.`],
  ];
  return (
    <>
      <dl className="divide-y divide-[var(--color-border-strong)]">
        {items.map(([label, value]) => <div className="flex flex-wrap justify-between gap-2 py-2" key={label}>
          <dt className="sy-muted">{label}</dt>
          <dd className="wrap-anywhere font-medium">{value}</dd>
        </div>)}
      </dl>
      <p className="sy-muted text-xs">Checked {new Date(check.checkedAt).toLocaleString()}</p>
    </>
  );
}

function Uptime({ monitor }: { monitor: Monitor }) {
  const last = monitor.history[0];
  if (!last) return <p className="sy-muted">Run a check to measure response time and start a history.</p>;
  return (
    <>
      <div className="grid grid-cols-2 gap-3 rounded-lg bg-[var(--color-surface)] p-3">
        <div>
          <span className="sy-label">Last response</span>
          <strong className={last.ok ? "text-[var(--color-ok)]" : "text-[var(--color-danger)]"}>
            {monitor.down ? "Down" : last.ok ? "Reachable" : "Check failed"}
          </strong>
          <p className="sy-muted">{last.status ? `HTTP ${last.status}` : "No response"} · {last.latencyMs} ms</p>
        </div>
        <div>
          <span className="sy-label">Failures in a row</span>
          <strong>{monitor.failures}</strong>
          <p className="sy-muted">Marked down at {monitor.threshold}</p>
        </div>
      </div>
      <details>
        <summary className="cursor-pointer underline underline-offset-4">Check history ({monitor.history.length})</summary>
        <ol className="mt-2 max-h-52 overflow-y-auto focus-visible:outline-2 focus-visible:outline-violet" tabIndex={0} aria-label="Recent uptime checks">
          {monitor.history.map((sample, i) => <li key={i} className="flex flex-wrap justify-between gap-1 py-1 text-xs">
            <span className="sy-muted">{new Date(sample.at).toLocaleString()}</span>
            <span>{sample.ok ? "Passed" : "Failed"} · {sample.status ?? "No response"} · {sample.latencyMs} ms</span>
          </li>)}
        </ol>
      </details>
    </>
  );
}

function Preview({ link }: { link: NonNullable<PublisherView["preview"]> }) {
  const [expired, setExpired] = useState(() => link.expiresAt <= Date.now());
  const [feedback, setFeedback] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, link.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [link.expiresAt]);
  return expired ? <p role="status">Preview expired. Create another link to continue.</p> : (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        <a className="sy-button" target="_blank" rel="noreferrer" href={link.url}>
          Open preview <ExternalLink className="size-4" aria-hidden="true" /><span className="sr-only"> in new tab</span>
        </a>
        <button type="button" className="sy-button" onClick={async () => {
          try {
            await navigator.clipboard.writeText(new URL(link.url, window.location.origin).href);
            setFeedback("Preview link copied.");
          } catch {
            setFeedback("Copy the address from the Open preview link.");
          }
        }}>Copy link</button>
      </div>
      <p className="sy-muted">Expires {new Date(link.expiresAt).toLocaleString()}</p>
      <p role="status">{feedback}</p>
    </div>
  );
}

type Props = PublisherProps & { preview?: PublisherView["preview"] };

function DomainActions({ app, send, domain, preview }: Props & { domain: PublisherDomain }) {
  const simple = useDensity().mode === "simple";
  const [redirect, setRedirect] = useState<RedirectRule>(domain.checklist?.redirect ?? "none");
  const [threshold, setThreshold] = useState(domain.monitor.threshold);
  const [minutes, setMinutes] = useState(30);
  const target = { appId: app.id, domainId: domain.id };
  const released = app.releases.some(release => release.current);
  return (
    <>
      <ToolSection id="domain-check" title="Check your address and secure connection">
        <section className="sy-card space-y-4" aria-labelledby="readiness-heading">
          <h2 className="text-lg font-semibold" id="readiness-heading">
            {simple ? "Check your web address" : "Domain and TLS checklist"}
          </h2>
          <div className="flex flex-wrap items-end gap-3">
            <label className="min-w-0 flex-1 basis-44"><span className="sy-label">Redirect to verify</span>
              <select className="sy-field" value={redirect} onChange={event => setRedirect(event.target.value as RedirectRule)}>
                <option value="none">Skip redirect</option>
                <option value="apex">www to root domain</option>
                <option value="www">Root domain to www</option>
              </select>
            </label>
            <button type="button" className="sy-button" onClick={() => send({ action: "check", ...target, redirect })}>Check domain</button>
          </div>
          {domain.checklist ? <Checklist check={domain.checklist} /> :
            <p className="sy-muted">Check that visitors can reach the right server over a secure connection. Add both addresses before checking redirects.</p>}
        </section>
      </ToolSection>
      <ToolSection id="preview" title="Create a temporary preview link" advanced>
        <section className="sy-card space-y-4" aria-labelledby="preview-heading">
          <h2 id="preview-heading" className="flex items-center gap-2 text-lg font-semibold"><Link2 aria-hidden="true" className="size-5" /> Preview link</h2>
          <p className="sy-muted">{released ? "This link opens the current domain for your signed-in account until it expires or the release changes." : "A completed build is required to create a preview."}</p>
          <div className="flex flex-wrap items-end gap-3">
            <label className="min-w-0 flex-1 basis-36"><span className="sy-label">Link lifetime</span>
              <select className="sy-field" value={minutes} onChange={event => setMinutes(Number(event.target.value))}>
                <option value={5}>5 minutes</option><option value={30}>30 minutes</option>
                <option value={60}>1 hour</option><option value={1440}>24 hours</option>
              </select>
            </label>
            <button className="sy-button" type="button" disabled={!released}
              onClick={() => send({ action: "preview", ...target, minutes })}>Create link</button>
          </div>
          {released && preview?.url.startsWith(`/api/site-publisher/preview?token=${app.id}.${domain.id}.`) &&
            <Preview key={preview.url} link={preview} />}
        </section>
      </ToolSection>
      <ToolSection id="uptime" title="Check if the site is reachable" advanced>
        <section className="sy-card space-y-4" aria-labelledby="uptime-heading">
          <h2 id="uptime-heading" className="flex items-center gap-2 text-lg font-semibold"><Activity className="size-5" aria-hidden="true" /> Uptime</h2>
          <Uptime monitor={domain.monitor} />
          <div className="flex flex-wrap items-end gap-3">
            <label className="min-w-0 flex-1 basis-44"><span className="sy-label">Failure threshold</span>
              <select className="sy-field" value={threshold} onChange={event => setThreshold(Number(event.target.value))}>
                {Array.from({ length: 10 }, (_, i) => <option key={i}>{i + 1}</option>)}
              </select>
            </label>
            <button type="button" className="sy-button" onClick={() => send({ action: "probe", ...target, threshold })}>Check uptime</button>
          </div>
        </section>
      </ToolSection>
    </>
  );
}

export function DomainTools(props: Props & { onDomainChange?: () => void }) {
  const { app } = props;
  const [selected, setSelected] = useState(app.domains[0]?.id ?? "");
  const domain = app.domains.find(item => item.id === selected) ?? app.domains[0];
  return (
    <div className="min-w-0 space-y-5">
      <ToolSection id="domains" title="Site address" alternateIds={domain ? undefined : domainActions} className="sy-enter">
        <section className="sy-card space-y-3" aria-labelledby="address-heading">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="address-heading" className="flex items-center gap-2 text-lg font-semibold"><Globe aria-hidden="true" className="size-5" /> Site address</h2>
            <Link className="underline underline-offset-4" href={`/?${serializeDeeplink("", app.id, "domains")}`}>Manage domains</Link>
          </div>
          {domain
            ? <select aria-label="Public domain for previews and checks" className="sy-field" value={domain.id} onChange={event => {
              setSelected(event.target.value);
              props.onDomainChange?.();
            }}>
              {app.domains.map(item => <option key={item.id} value={item.id}>{item.url}</option>)}
            </select>
            : <p className="sy-muted">Choose Manage domains to add the address customers will visit. Then you can check the connection and create preview links.</p>}
          {domain && (domain.monitor.down || domain.monitor.history[0]?.ok === false) && (
            <p role="status" className="text-[var(--color-danger)]">
              {domain.monitor.down ? "This site was down at the last check." : "The last check failed."} Review uptime below.
            </p>
          )}
        </section>
      </ToolSection>
      {domain && <DomainActions key={domain.id + domain.url} {...props} domain={domain} />}
    </div>
  );
}
