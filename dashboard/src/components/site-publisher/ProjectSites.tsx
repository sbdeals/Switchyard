import { useState } from "react";
import Link from "next/link";
import { ExternalLink, LockKeyhole, RefreshCw } from "lucide-react";
import { serializeDeeplink } from "@/lib/deeplink";
import {
  plannedAccess, safeSiteLink, teamNames, teams, visibilityNames,
  type DirectorySite, type SiteAccess, type SiteDirectory, type SiteProject, type SiteUpdate, type Team,
} from "@/lib/site-publisher/directory";

type AccessProps = {
  site: DirectorySite;
  canManage: boolean;
  pending: boolean;
  save: (update: SiteUpdate) => void;
};

function Delegation({ site, canManage, pending, save }: AccessProps) {
  const [visibility, setVisibility] = useState(site.access.visibility);
  const [selected, setSelected] = useState(site.access.teams);
  const draft: SiteAccess = { visibility, teams: visibility === "restricted" ? selected : [] };
  const missingTeam = visibility === "restricted" && !selected.length;
  const changed = visibility !== site.access.visibility ||
    teams.some(team => plannedAccess(draft, team) !== plannedAccess(site.access, team));
  function toggle(team: Team) {
    setSelected(current => current.includes(team) ? current.filter(t => t !== team) : [...current, team]);
  }
  return (
    <details className="mt-3">
      <summary className="w-fit rounded text-sm font-medium">
        Role &amp; team delegation
        <span className="ml-2 font-normal text-fg-muted">
          {site.access.visibility === "public" ? "Everyone" :
            [...site.access.teams.map(t => teamNames[t]), teamNames.admin].join(", ")}
        </span>
      </summary>
      <fieldset disabled={pending} className="mt-3 flex min-w-0 flex-wrap items-end gap-4 rounded-lg bg-surface p-3">
        <legend className="sr-only">Access plan for {site.name}</legend>
        {canManage && <label>
          <span className="sy-label">Visibility</span>
          <select className="sy-field" value={visibility} onChange={event => {
            setVisibility(event.target.value as SiteAccess["visibility"]);
          }}>
            {Object.entries(visibilityNames).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>}
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
          {teams.map(team => <label key={team} className="inline-flex min-h-10 items-center gap-2">
            <input type="checkbox" className="size-4 accent-violet" checked={plannedAccess(draft, team)}
              disabled={!canManage || visibility !== "restricted"} onChange={() => toggle(team)} />
            {teamNames[team]}
          </label>)}
          <span className="inline-flex min-h-10 items-center gap-2">
            <LockKeyhole aria-hidden className="size-4 text-fg-muted" />
            {teamNames.admin} · Full access
          </span>
        </div>
        {canManage && <button type="button" disabled={missingTeam || !changed} className="sy-primary sm:ml-auto"
          onClick={() => save({ id: site.id, ...draft })}>Save access plan</button>}
        {missingTeam && <p className="sy-muted basis-full" role="status">Choose at least one team or select Private for admin access only.</p>}
        {canManage && site.application && <p className="basis-full text-xs text-fg-muted">
          {site.application.basicAuth ? "Basic auth is configured for this app." : "This app has no Basic auth users."}{" "}
          <Link href={`/?${serializeDeeplink("", site.application.id, "settings")}`} prefetch={false}
            className="underline underline-offset-4 hover:text-fg">Review sign-in settings in Workspace</Link>
        </p>}
      </fieldset>
    </details>
  );
}

export function ProjectSites({ directory, project, pending, select, refresh, save }: {
  directory?: SiteDirectory;
  project?: SiteProject;
  pending: boolean;
  select: (id: string) => void;
  refresh: () => void;
  save: AccessProps["save"];
}) {
  const sites = project?.sites.filter(site => safeSiteLink(site.url)) ?? [];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <label className="min-w-0 flex-1 basis-48 sm:max-w-sm">
          <span className="sy-label">Project</span>
          <select className="sy-field" disabled={!project || pending} value={project?.id ?? ""}
            onChange={event => select(event.target.value)}>
            {!project && <option value="">{pending ? "Loading projects…" : "No projects"}</option>}
            {directory?.projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
        <button className="sy-button" type="button" onClick={refresh} disabled={pending}>
          <RefreshCw className="size-4" aria-hidden /> Refresh
        </button>
        <Link className="py-2 text-fg-muted underline-offset-4 hover:text-fg hover:underline sm:ml-auto"
          href="/?workspace=1" prefetch={false}>Manage deployments in Workspace →</Link>
      </div>
      {directory && (sites.length ? <>
        <p className="sy-muted">
          {!directory.canManage && <strong>Read-only. </strong>}
          Shared access plans leave visitor permissions unchanged. Set up sign-in on each website to enforce them.
        </p>
        <ul className="sy-card sy-enter divide-y divide-border-strong py-0 sm:py-0" aria-label="Project sites">
          {sites.map(site => <li key={site.id} className="py-4">
            <div className="flex flex-wrap items-center gap-3">
              <div className="min-w-0 flex-1 basis-56">
                <h2 className="text-base font-semibold">{site.name}</h2>
                <p className="text-xs text-fg-muted">{site.url}</p>
              </div>
              <div className="sm:min-w-36">
                <span className="mr-2 text-xs text-fg-muted">Visibility</span>
                {visibilityNames[site.access.visibility]}
              </div>
              <a href={site.url} className="sy-button" target="_blank" rel="noopener noreferrer">
                Open <span className="sr-only">{site.name} in a new tab</span><ExternalLink className="size-4" aria-hidden />
              </a>
            </div>
            <Delegation key={JSON.stringify([directory.canManage, site.access])}
              site={site} canManage={directory.canManage} pending={pending} save={save} />
          </li>)}
        </ul>
      </> : <section className="sy-card sy-enter space-y-2">
        <h2 className="text-base font-semibold">No sites here yet</h2>
        <p className="sy-muted">Deploy a website or connect a domain in Workspace, then refresh this directory.</p>
        <Link href="/?workspace=1" prefetch={false} className="inline-block py-1 font-medium underline underline-offset-4">Open Workspace</Link>
      </section>)}
    </div>
  );
}
