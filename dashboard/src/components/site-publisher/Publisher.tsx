"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ToolSection } from "@/components/platform/ToolSection";
import { signInHref } from "@/lib/action-call";
import { ApiError, apiFetch } from "@/lib/api-client";
import type { SiteDirectory, SiteUpdate } from "@/lib/site-publisher/directory";
import type { PublisherCommand, PublisherView } from "@/lib/site-publisher/model";
import { ProjectSites } from "./ProjectSites";
import { PublishWizard, Releases } from "./PublishWizard";
import { domainActions, DomainTools } from "./DomainTools";

const needsApp = ["releases", "domains", ...domainActions];
const advancedIds = ["publish", ...needsApp];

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

type Action = PublisherCommand | SiteUpdate | "advanced" | "refresh";

async function load(action: Action, signal?: AbortSignal, reloadAdvanced = false) {
  if (action === "refresh") {
    const response = await apiFetch("/api/site-publisher/directory", { cache: "no-store", redirect: "error", signal });
    const directory = await response.json() as SiteDirectory;
    if (!Array.isArray(directory?.projects) || typeof directory.canManage !== "boolean") throw new Error();
    const view = directory.canManage && reloadAdvanced ? await fetchPublisher(undefined, signal) : undefined;
    return { directory, view, notice: signal ? "" : "Project sites refreshed." };
  }
  if (action !== "advanced" && "teams" in action) {
    const response = await apiFetch("/api/site-publisher/directory", {
      method: "POST", cache: "no-store", redirect: "error",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(action),
    });
    return { saved: await response.json() as SiteUpdate, notice: "Access plan saved." };
  }
  const command = action === "advanced" ? undefined : action;
  const view = await fetchPublisher(command);
  return { view, notice: command ? feedback(command, view) : "" };
}

export function Publisher() {
  const [directory, setDirectory] = useState<SiteDirectory>();
  const [projectId, setProjectId] = useState("");
  const [view, setView] = useState<PublisherView>();
  const [selected, setSelected] = useState("");
  const [pending, setPending] = useState(true);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState<ApiError>();
  const project = directory?.projects.find(item => item.id === projectId) ?? directory?.projects[0];
  const apps = view?.apps.filter(item => item.projectId === project?.id) ?? [];
  const app = apps.find(item => item.id === selected) ?? apps[0];

  function request(action: Action, signal?: AbortSignal, reloadAdvanced = false) {
    return load(action, signal, reloadAdvanced).then(({ saved, directory, view, notice }) => {
      if (signal?.aborted) return;
      if (saved) {
        const { id, visibility, teams } = saved;
        setDirectory(current => current && ({
          ...current,
          projects: current.projects.map(project => ({
            ...project, sites: project.sites.map(site => site.id === id ? { ...site, access: { visibility, teams } } : site),
          })),
        }));
      } else {
        setView(view);
        if (directory) {
          setDirectory(directory);
          setProjectId(id => directory.projects.some(item => item.id === id) ? id : directory.projects[0]?.id ?? "");
        }
      }
      setNotice(notice);
      setError(undefined);
    }, cause => {
      if (signal?.aborted) return;
      const failure = cause instanceof ApiError ? cause : new ApiError("Could not reach the publisher. Refresh to check the latest status.", 0);
      if ([401, 403, 404].includes(failure.status)) {
        setDirectory(undefined);
        setView(undefined);
      }
      setNotice("");
      setError(failure);
    }).finally(() => {
      if (!signal?.aborted) setPending(false);
    });
  }

  useEffect(() => {
    const controller = new AbortController();
    void request("refresh", controller.signal);
    return () => controller.abort();
  }, []);

  function send(action: Action) {
    if (pending) return;
    setPending(true);
    setError(undefined);
    void request(action, undefined, !!view);
  }

  function clearFeedback() {
    setNotice("");
    setError(undefined);
  }

  return (
    <div className="space-y-4 text-sm">
      <ToolSection id="project-sites" title="Project sites">
        <ProjectSites directory={directory} project={project} pending={pending}
          refresh={() => send("refresh")} save={send} select={id => {
            setProjectId(id);
            clearFeedback();
          }} />
      </ToolSection>
      <p role="status" className="sy-muted empty:hidden">{pending ? "Contacting the publisher…" : notice}</p>
      {error && <p role="alert" className="text-[var(--color-danger)]">
        {error.message} {error.status === 401 && <a href={signInHref("/publisher")} className="underline">Sign in</a>}
      </p>}
      {directory?.canManage && <ToolSection id="domain-settings" title="Domain settings and publishing"
        alternateIds={view ? undefined : advancedIds}>
        <details className="space-y-4" onToggle={event => {
          if (event.currentTarget.open && !view) send("advanced");
        }}>
          <summary className="rounded-lg border border-border-strong bg-surface px-4 py-3 font-medium text-fg-muted hover:text-fg">
            Advanced · Domain settings and publishing
          </summary>
          {!view && !pending && <button type="button" className="sy-button" onClick={() => send("advanced")}>
            Load domain settings
          </button>}
          {!app && view && <ToolSection id="publish" title="Website setup" alternateIds={needsApp} className="sy-card sy-enter space-y-3">
            <p className="sy-muted">Add a website as a service in Workspace to use publishing, DNS and HTTPS checks.</p>
            <Link className="sy-button" href="/?tool=deploy" prefetch={false}>Add a website in Workspace</Link>
          </ToolSection>}
          {app && <>
            <label className="block sm:max-w-lg">
              <span className="sy-label">Application</span>
              <select className="sy-field" disabled={pending} value={app.id} onChange={event => {
                setSelected(event.target.value);
                clearFeedback();
              }}>
                {apps.map(item => <option key={item.id} value={item.id}>{item.name} · {item.domains[0]?.url ?? item.id}</option>)}
              </select>
            </label>
            <fieldset key={app.id} disabled={pending} aria-busy={pending}
              className="grid min-w-0 gap-5 lg:grid-cols-2">
              <legend className="sr-only">Publish and manage {app.name}</legend>
              <DomainTools app={app} send={send} preview={view?.preview} onDomainChange={clearFeedback} />
              <div className="min-w-0 space-y-5">
                <ToolSection id="publish" title="Publish a release" advanced>
                  <PublishWizard app={app} send={send} />
                </ToolSection>
                <ToolSection id="releases" title="View or restore an earlier release" advanced>
                  <Releases app={app} send={send} />
                </ToolSection>
              </div>
            </fieldset>
          </>}
        </details>
      </ToolSection>}
    </div>
  );
}
