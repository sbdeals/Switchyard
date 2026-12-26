"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { RefreshCw } from "lucide-react";
import { ToolSection } from "@/components/platform/ToolSection";
import { signInHref } from "@/lib/action-call";
import { ApiError, apiFetch } from "@/lib/api-client";
import type { PublisherCommand, PublisherView } from "@/lib/site-publisher/model";
import { PublishWizard, Releases } from "./PublishWizard";
import { domainActions, DomainTools } from "./DomainTools";

const needsApp = ["releases", "domains", ...domainActions];

export function feedback(command: PublisherCommand, view: PublisherView) {
  if (command.action === "publish") return "Publish requested. Follow the build in deployment history, then refresh here.";
  if (command.action === "rollback") return "Rollback requested. Refresh when deployment finishes.";
  if (command.action === "preview") return "Your preview link is ready.";
  const site = view.apps.find(app => app.id === command.appId)?.domains.find(item => item.id === command.domainId);
  if (command.action === "probe") {
    const last = site?.monitor.history[0];
    if (!last) return "No uptime result is available.";
    const status = site?.monitor.down ? "Down" : last.ok ? "Reachable" : "Check failed";
    return `${status}. ${last.status ? `HTTP ${last.status}` : "No response"} in ${last.latencyMs} ms.`;
  }
  const check = site?.checklist;
  if (!check) return "No domain result is available.";
  return check.hstsReady ? "Domain checks passed. Review strict HTTPS settings in the checklist."
    : "The domain needs attention. Review the domain and TLS checklist.";
}

export async function fetchPublisher(command?: PublisherCommand, signal?: AbortSignal): Promise<PublisherView> {
  const response = await apiFetch("/api/site-publisher", {
    cache: "no-store",
    redirect: "error",
    signal,
    ...(command && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(command) }),
  });
  const view = await response.json() as PublisherView;
  if (!Array.isArray(view?.apps)) throw new Error();
  return view;
}

export function Publisher() {
  const [view, setView] = useState<PublisherView>();
  const [selected, setSelected] = useState("");
  const [pending, setPending] = useState(true);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState<ApiError>();
  const app = view?.apps.find(item => item.id === selected) ?? view?.apps[0];

  function request(command?: PublisherCommand, signal?: AbortSignal) {
    return fetchPublisher(command, signal).then(result => {
      if (signal?.aborted) return;
      setView(result);
      setSelected(id => result.apps.some(item => item.id === id) ? id : result.apps[0]?.id ?? "");
      setNotice(command ? feedback(command, result) : signal ? "" : "Applications refreshed.");
      setError(undefined);
    }, cause => {
      if (signal?.aborted) return;
      const failure = cause instanceof ApiError ? cause : new ApiError("Could not reach the publisher. Refresh to check the latest status.", 0);
      if ([401, 403, 404].includes(failure.status)) setView(undefined);
      setNotice("");
      setError(failure);
    }).finally(() => {
      if (!signal?.aborted) setPending(false);
    });
  }

  useEffect(() => {
    const controller = new AbortController();
    void request(undefined, controller.signal);
    return () => controller.abort();
  }, []);

  function send(command?: PublisherCommand) {
    if (pending) return;
    setPending(true);
    setError(undefined);
    void request(command);
  }

  function clearFeedback() {
    setNotice("");
    setError(undefined);
  }

  return (
    <div className="space-y-4 text-sm">
      <div className="flex flex-wrap items-end gap-3">
        {app && <label className="min-w-0 flex-1 basis-64">
          <span className="sy-label">Application</span>
          <select className="sy-field" disabled={pending} value={app.id} onChange={event => {
            setSelected(event.target.value);
            clearFeedback();
          }}>
            {view?.apps.map(item => <option key={item.id} value={item.id}>{item.name} · {item.domains[0]?.url ?? item.id}</option>)}
          </select>
        </label>}
        <button className="sy-button" type="button" onClick={() => send()} disabled={pending}>
          <RefreshCw className="size-4" aria-hidden="true" /> Refresh
        </button>
      </div>
      <p role="status" className="sy-muted">{pending ? "Contacting the publisher…" : notice}</p>
      {error && <p role="alert" className="text-[var(--color-danger)]">
        {error.message} {error.status === 401 && <a href={signInHref("/publisher")} className="underline">Sign in</a>}
      </p>}
      {!app && view && <ToolSection id="publish" title="Website setup" alternateIds={needsApp} className="sy-card sy-enter space-y-3">
        <h2 className="text-lg font-semibold">Connect your first site</h2>
        <p className="sy-muted max-w-prose">Start with your website’s code in a Git repository. Add it as a service, then return here to publish and connect your web address.</p>
        <Link className="sy-primary" href="/?tool=deploy" prefetch={false}>Add a website</Link>
      </ToolSection>}
      {app && <fieldset key={app.id} disabled={pending} aria-busy={pending}
        className="grid min-w-0 gap-5 lg:grid-cols-2">
        <legend className="sr-only">Publish and manage {app.name}</legend>
        <div className="min-w-0 space-y-5">
          <ToolSection id="publish" title="Publish a release" className="sy-enter">
            <PublishWizard app={app} send={send} />
          </ToolSection>
          <ToolSection id="releases" title="View or restore an earlier release" advanced>
            <Releases app={app} send={send} />
          </ToolSection>
        </div>
        <DomainTools app={app} send={send} preview={view?.preview} onDomainChange={clearFeedback} />
      </fieldset>}
    </div>
  );
}
