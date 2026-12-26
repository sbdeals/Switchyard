"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowRight, FileInput, LockKeyhole, TriangleAlert } from "lucide-react";
import { CopyBlock, DownloadJson, control, heading, muted, panel, primary, secondary } from "@/components/planner-ui";
import { ApiError, apiFetch } from "@/lib/api-client";
import {
  MAX_IMPORT_BYTES, providers, type MigrationInput, type MigrationPlan, type Provider,
} from "@/lib/migrations/import-types";
import { migrationSamples } from "@/lib/migrations/samples";
import { cn } from "@/lib/utils";
import { ServiceMappingList } from "./ImportServices";

const sources: Record<Provider, { title: string; summary: string }> = {
  railway: { title: "Railway", summary: "Web, worker and private references" },
  render: { title: "Render", summary: "Orders API, invoices, cron and Postgres" },
  vercel: { title: "Vercel", summary: "Next.js, Edge, KV and Blob" },
  heroku: { title: "Heroku", summary: "Procfile with a release task" },
  compose: { title: "Docker Compose", summary: "App, Postgres and volume mounts" },
};

const sizeHint = `Use one UTF-8 configuration file up to ${MAX_IMPORT_BYTES / 1024} KiB.`;

export function Importer() {
  const upload = useRef<HTMLInputElement>(null);
  const paste = useRef<HTMLTextAreaElement>(null);
  const feedback = useRef<HTMLDivElement>(null);
  const [provider, setProvider] = useState<Provider | "">("");
  const [result, setResult] = useState<{ plan: MigrationPlan; sample: boolean } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    // Return focus after disabling the submitter, unless the operator moved on.
    if ((result || error) && document.activeElement === document.body) {
      feedback.current?.querySelector<HTMLElement>('[tabindex="-1"]')?.focus();
    }
  }, [result, error]);

  async function analyze(sample?: Provider) {
    setBusy(true);
    setError("");
    setResult(null);
    try {
      let input: MigrationInput;
      if (sample) {
        input = { ...migrationSamples[sample], provider: sample };
      } else {
        const file = upload.current?.files?.[0];
        const text = paste.current?.value ?? "";
        if (Boolean(file) === Boolean(text.trim())) {
          setError("Choose a file or paste a configuration. Use only one source at a time.");
          return;
        }
        if ((file?.size ?? new TextEncoder().encode(text).length) > MAX_IMPORT_BYTES) {
          setError(sizeHint);
          return;
        }
        input = file
          ? { filename: file.name, content: new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()) }
          : { content: text };
        if (provider) input.provider = provider;
        // Keep source material out of React state and clear it before submission.
        if (upload.current) upload.current.value = "";
        if (paste.current) paste.current.value = "";
      }
      const response = await apiFetch("/api/migrations/import", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input), cache: "no-store", redirect: "error",
      });
      setResult({ plan: await response.json(), sample: Boolean(sample) });
    } catch (cause) {
      if (cause instanceof ApiError && [400, 413, 422].includes(cause.status)) {
        setError("Check the syntax, size and provider, then import the configuration again.");
      } else if (cause instanceof ApiError && [401, 403].includes(cause.status)) {
        setError("Access denied. Sign in again to import a configuration.");
      } else {
        setError(`Unable to generate the plan. ${sizeHint} Check your connection and retry.`);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-[3fr_2fr]">
        <form className={panel} autoComplete="off" onSubmit={(event) => {
          event.preventDefault();
          void analyze();
        }}>
          <fieldset className="min-w-0 space-y-3" disabled={busy}>
            <legend className={heading}>Import configuration</legend>
            <p className={muted} id="import-limit">{sizeHint} Remove live credentials first.</p>
            <label className="block text-sm font-medium">
              Provider
              <select className={cn(control, "mt-1 w-full")} value={provider}
                onChange={(event) => setProvider(event.target.value as Provider | "")}>
                <option value="">Detect automatically</option>
                {providers.map((key) => <option key={key} value={key}>{sources[key].title}</option>)}
              </select>
            </label>
            <label className="block text-sm font-medium">
              Configuration file
              <input ref={upload} type="file" aria-describedby="import-limit"
                className={cn(control, "mt-1 block w-full truncate file:mr-3 file:cursor-pointer file:font-medium file:text-[var(--color-violet)]")} />
            </label>
            <label className="block text-sm font-medium">
              Or paste configuration
              <textarea ref={paste} rows={4} maxLength={MAX_IMPORT_BYTES} spellCheck={false} autoComplete="off" autoCorrect="off"
                onPaste={(event) => {
                  // Reject oversized pastes before the browser silently truncates a config.
                  const { value, selectionStart, selectionEnd } = event.currentTarget;
                  const text = event.clipboardData.getData("text/plain");
                  if (text.length > MAX_IMPORT_BYTES || new TextEncoder().encode(
                    value.slice(0, selectionStart) + text + value.slice(selectionEnd),
                  ).length > MAX_IMPORT_BYTES) {
                    event.preventDefault();
                    setError(sizeHint);
                  } else setError("");
                }}
                aria-describedby="import-limit" placeholder="JSON, TOML, YAML or Procfile"
                className={cn(control, "mt-1 block w-full resize-y font-mono")} />
            </label>
            <div className="flex flex-wrap gap-2">
              <button type="submit" className={primary}>
                <FileInput className="size-4" aria-hidden="true" /> Generate plan
              </button>
              <button type="reset" className={secondary} onClick={() => {
                setProvider("");
                setError("");
                setResult(null);
              }}>Clear</button>
            </div>
            <p className={muted}>
              Switchyard sends the source to your dashboard for analysis and discards it.
              Plans omit environment values.
            </p>
          </fieldset>
        </form>

        <section className={panel} aria-labelledby="sample-configs">
          <h2 className={heading} id="sample-configs">Try a sample</h2>
          <p className={cn(muted, "mt-2 mb-3")}>Select a provider to generate an example plan.</p>
          <div className="space-y-2">
            {providers.map((key) => (
              <button key={key} type="button" disabled={busy} onClick={() => void analyze(key)}
                className={cn(secondary, "w-full justify-between gap-3 text-left whitespace-normal")}>
                <span>
                  <span className="block font-medium">{sources[key].title}</span>
                  <span className={cn(muted, "block font-normal")}>{sources[key].summary}</span>
                </span>
                <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
              </button>
            ))}
          </div>
        </section>
      </div>
      <div ref={feedback}>
        {error && <p role="alert" tabIndex={-1} className="text-sm text-[var(--color-danger)]">{error}</p>}
        <div role="status" aria-live="polite" className={cn(muted, !busy && "sr-only")}>
          {busy ? "Generating migration plan…" : result &&
            `${sources[result.plan.provider].title} plan ready. Services mapped ${result.plan.services.length}. Warnings ${result.plan.warnings.length}.`}
        </div>
        {result && <PlanResults {...result} />}
      </div>
    </div>
  );
}

function PlanResults({ plan, sample }: { plan: MigrationPlan; sample: boolean }) {
  const [checked, setChecked] = useState(0);

  return (
    <section aria-labelledby="migration-plan" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
        <h2 className="text-lg font-semibold" id="migration-plan" tabIndex={-1}>
          {sources[plan.provider].title} {sample ? "sample" : "migration"} plan
        </h2>
        <DownloadJson filename="switchyard-migration-plan.json" value={plan} label="Download plan JSON" />
      </div>
      {plan.warnings.length > 0 && (
        <section className={panel}>
          <h3 className={cn(heading, "flex items-center gap-2 text-[var(--color-warn)]")}>
            <TriangleAlert className="size-4" aria-hidden="true" /> Manual review
          </h3>
          <ul className="mt-3 list-disc space-y-2 pl-5 text-sm">
            {plan.warnings.map((warning, index) => <li key={index}>{warning}</li>)}
          </ul>
        </section>
      )}
      <ServiceMappingList plan={plan} />
      <section className={panel}>
        <h3 className={heading}>Environment checklist</h3>
        {plan.environment.length === 0
          ? <p className={cn(muted, "mt-2")}>No variables found. Check the source platform for additional settings.</p>
          : <>
            <p className={cn(muted, "mt-2")}>Check each variable after configuring it on the target. Progress lasts for this preview.</p>
            <p className="my-3 text-sm font-medium" role="status">{checked} of {plan.environment.length} configured</p>
            <ul className="divide-y divide-[var(--color-border-strong)]">
              {plan.environment.map((item, index) => (
                <li key={index}>
                  <label className="flex cursor-pointer items-start gap-3 py-3 text-sm [overflow-wrap:anywhere]">
                    <input type="checkbox" autoComplete="off" className="mt-0.5 size-4 shrink-0 accent-[var(--color-brand-strong)]"
                      onChange={(event) => {
                        const delta = event.target.checked ? 1 : -1;
                        setChecked((count) => count + delta);
                      }} />
                    <span className="grid min-w-0 flex-1 gap-1 sm:grid-cols-[1fr_auto]">
                      <span><code>{item.name}</code> · {item.service}</span>
                      <span className="flex flex-wrap items-center gap-2">
                        {item.required ? "Required" : "Optional"}
                        {item.secret && <span className="inline-flex items-center gap-1 text-[var(--color-warn)]">
                          <LockKeyhole className="size-3" aria-hidden="true" /> Secret
                        </span>}
                      </span>
                      {item.reference && <span className={cn(muted, "sm:col-span-2")}>Reference → {item.reference}</span>}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </>}
      </section>
      <details className={panel}>
        <summary className="cursor-pointer text-sm font-medium">Preview and copy plan JSON</summary>
        <div className="mt-3"><CopyBlock label="Migration plan" text={JSON.stringify(plan, null, 2)} /></div>
      </details>
    </section>
  );
}
