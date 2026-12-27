"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { Users } from "lucide-react";
import { ApiError } from "@/lib/api-client";
import { containsSwitchyardCredential } from "@/lib/credential-pattern";
import { secureDashboardOrigin } from "@/lib/device-transport";
import type { DeviceSnapshot } from "@/lib/devices/types";
import { isSessionExpired, subscribeSessionExpiry } from "@/lib/session-expiry";
import type { TeamSnapshot } from "@/lib/team/access";
import { AuditRows, CopyValue, Dialog, request } from "./shared";

type Projects = DeviceSnapshot["projects"];
type Member = TeamSnapshot["members"][number];
type Invite = Pick<Member, "name" | "role" | "projectId"> & { action: "invite"; ttlHours: number };
type Receipt = Pick<Member, "id" | "expiresAt"> & { token: string };
type Panel =
  | { type: "invite"; draft?: Invite }
  | { type: "review"; invite: Invite }
  | { type: "issued"; invite: Invite; receipt: Receipt }
  | { type: "revoke"; member: Member }
  | { type: "changed" };

const durations = new Map([[1, "1 hour"], [24, "1 day"], [168, "1 week"], [720, "30 days"]]);
const roles = { viewer: "Viewer", operator: "Operator" };
const active = (m: Member, now: number) => m.revokedAt === undefined && m.expiresAt > now;

function actionNotice(error: unknown, action: "invite" | "revoke") {
  // Never display a response body that could reflect a credential.
  if (error instanceof ApiError) {
    if (error.status === 403) return secureDashboardOrigin(window.location.origin)
      ? "You no longer have permission to make this change."
      : "Use HTTPS or a localhost tunnel to manage access.";
    if (error.status === 400) return "Check the name and project details before trying again.";
    if (error.status === 409) return "Revoke an unused token before inviting another teammate.";
  }
  return action === "invite"
    ? "Couldn’t confirm creation. Revoke any new token you didn’t save before inviting again."
    : "Couldn’t confirm revocation. Check active access before trying again.";
}

function projectLabel(projects: Projects, id: string) {
  const project = projects.find(p => p.projectId === id);
  if (!project?.name) return id;
  return projects.some(p => p.projectId !== id && p.name === project.name)
    ? project.name + " · " + id : project.name;
}

function DateLabel({ at }: { at: number }) {
  const date = new Date(at);
  return <time dateTime={date.toISOString()}>{date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</time>;
}

// Names can repeat. Only the original grant can keep its one-time token
// or a pending revocation visible after a refresh.
export function checkTeamPanel(panel: Panel | undefined, members: Member[], now: number): Panel | undefined {
  if (panel?.type !== "issued" && panel?.type !== "revoke") return panel;
  const expected = panel.type === "issued" ? panel.invite : panel.member;
  const { id, expiresAt } = panel.type === "issued" ? panel.receipt : panel.member;
  const member = members.find(m => m.id === id);
  if (member && active(member, now) && member.expiresAt === expiresAt && member.name === expected.name &&
      member.projectId === expected.projectId && member.role === expected.role) return panel;
  return { type: "changed" };
}

export function Team({ projects }: { projects: Projects }) {
  const expired = useSyncExternalStore(subscribeSessionExpiry, isSessionExpired, () => false);
  if (expired) return <p className="sy-muted" role="alert">Sign in again to manage project access.</p>;
  // Drop credentials and in-flight actions on a project scope change.
  const scope = projects.map(p => [p.projectId, p.name]).sort(([a], [b]) => a.localeCompare(b));
  return <Access key={JSON.stringify(scope)} projects={projects} />;
}

function Access({ projects }: { projects: Projects }) {
  const [data, setData] = useState<TeamSnapshot & { now: number }>();
  const [panel, setPanel] = useState<Panel>();
  const [offline, setOffline] = useState(false);
  const [notice, setNotice] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const polling = useRef<AbortController | null>(null);
  const writing = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    polling.current = controller;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const result = await request<TeamSnapshot>("/api/team", undefined,
          AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]));
        if (controller.signal.aborted) return;
        if (!Array.isArray(result.members) || !Array.isArray(result.audit)) throw new Error("Invalid access data");
        const now = Date.now();
        setData({ ...result, now });
        setPanel(current => checkTeamPanel(current, result.members, now));
        setOffline(false);
      } catch {
        if (controller.signal.aborted) return;
        setData(undefined);
        setPanel(undefined);
        setOffline(true);
      }
      timer = setTimeout(load, 10_000);
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); writing.current?.abort(); };
  }, [refresh]);

  useEffect(() => {
    if (panel?.type !== "issued" || !data) return;
    const remaining = panel.receipt.expiresAt - Date.now();
    if (remaining > 2_147_483_647) return; // Longer than a browser timer. Checked again on refresh.
    const timer = setTimeout(() => setPanel(current => current === panel ? { type: "changed" } : current), remaining);
    return () => clearTimeout(timer);
  }, [data, panel]);

  async function perform(input: Invite | { action: "revoke"; id: string }) {
    if (writing.current || !data) return;
    polling.current?.abort();
    const controller = new AbortController();
    writing.current = controller;
    setBusy(true);
    setNotice("");
    try {
      const result = await request<Receipt | { ok: true }>("/api/team", input,
        AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]));
      if (controller.signal.aborted) return;
      if (input.action === "invite") {
        if (!("token" in result) || !result.token || !result.id) throw new Error("Missing receipt");
        setPanel({ type: "issued", invite: input, receipt: result });
      } else {
        setPanel(undefined);
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      setPanel(undefined);
      setNotice(actionNotice(error, input.action));
    } finally {
      if (!controller.signal.aborted) {
        // Require a fresh authorized read before rendering the receipt.
        setData(undefined);
        writing.current = null;
        setBusy(false);
        setRefresh(n => n + 1);
      }
    }
  }

  if (offline) return <div className="flex flex-wrap items-center gap-3 py-6 text-sm" role="alert">
    <span>Couldn’t verify project access. If you lost a token, revoke it before inviting again.</span>
    <button className="sy-button" onClick={() => setRefresh(n => n + 1)}>Retry</button>
  </div>;
  if (!data) return <p role="status" className="sy-muted py-6">Checking project access…</p>;
  return <>
    {notice && <p className="my-3 text-sm text-warn" role="alert">{notice}</p>}
    <TeamList projects={projects} data={data} open={next => { setNotice(""); setPanel(next); }} />
    {panel && <TeamDialog key={panel.type} projects={projects} panel={panel} busy={busy}
      change={next => { if (!busy) setPanel(next); }} perform={perform} />}
  </>;
}

export function TeamList({ projects, data, open }: {
  projects: Projects; data: TeamSnapshot & { now: number }; open: (panel: Panel) => void;
}) {
  const current = data.members.filter(m => active(m, data.now));
  const past = data.members.filter(m => !active(m, data.now));
  const identify = (id: string) => {
    const member = data.members.find(m => m.id === id || "team:" + m.id === id);
    return member ? member.name + " (" + member.id.slice(0, 8) + ")" : projectLabel(projects, id);
  };
  function rows(members: Member[]) {
    return <ul className="divide-y divide-border">
      {members.map(m => <li key={m.id}
        className="grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-1 py-4 text-sm sm:grid-cols-[1.4fr_1fr_0.7fr_1.3fr_auto]">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 sm:block">
          <h3 className="font-medium">{m.name}</h3>
          <span className="text-xs text-fg-muted">ID {m.id.slice(0, 8)}</span>
        </div>
        <div className="max-sm:col-start-1 sm:contents">
          <span>{projectLabel(projects, m.projectId)}</span>
          <span className="sm:hidden"> · </span>
          <span>{roles[m.role]}</span>
        </div>
        <div className="text-[13px] text-fg-muted max-sm:col-start-1">
          {m.revokedAt !== undefined ? "Revoked" : active(m, data.now) ? "Expires" : "Expired"}{" "}
          <DateLabel at={m.revokedAt ?? m.expiresAt} />
        </div>
        {active(m, data.now) && <button className="sy-button max-sm:col-start-2 max-sm:row-span-3 max-sm:row-start-1"
          aria-label={"Revoke access for " + identify(m.id)} onClick={() => open({ type: "revoke", member: m })}>Revoke</button>}
      </li>)}
    </ul>;
  }
  return <section aria-label="Project access" className="min-w-0 wrap-anywhere">
    <div className="mt-6 divide-y divide-border rounded-2xl border border-border bg-bg-elevated px-4 sm:px-6">
      <div className="flex items-center gap-3 py-5 sm:gap-4">
        <span className="grid size-11 shrink-0 place-items-center rounded-xl border border-border bg-surface text-fg-muted">
          <Users size={19} aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="font-semibold">{projects.length === 1 ? projects[0].name : "Project access"}</h2>
          <p className="mt-0.5 text-[13px] text-fg-muted">{current.length
            ? current.length + (current.length === 1 ? " active token" : " active tokens")
            : projects.length ? "No invited teammates" : "Create a project to invite someone."}</p>
        </div>
        {projects.length
          ? <button className="sy-button" onClick={() => open({ type: "invite" })}>Invite</button>
          : <Link className="text-sm font-medium text-brand hover:underline" href="/?tool=projects">Create a project</Link>}
      </div>
      {!!current.length && rows(current)}
    </div>
    {!!past.length && <details className="mt-3 border-b border-border">
      <summary className="py-3 text-sm text-fg-muted">Past access ({past.length})</summary>
      {rows(past)}
    </details>}
    <details className="mt-2">
      <summary className="py-3 text-sm font-medium text-brand">History</summary>
      <AuditRows rows={data.audit} identify={identify} />
    </details>
  </section>;
}

function Invitation({ projects, draft, review }: {
  projects: Projects; draft?: Invite; review: (invite: Invite) => void;
}) {
  const [name, setName] = useState(draft?.name ?? "");
  const [role, setRole] = useState<Member["role"]>(draft?.role ?? "viewer");
  const [projectId, setProjectId] = useState(draft?.projectId ?? (projects.length === 1 ? projects[0].projectId : ""));
  const [ttlHours, setHours] = useState(draft?.ttlHours ?? 24);
  const valid = !!name.trim() && !containsSwitchyardCredential(name) && projects.some(p => p.projectId === projectId);
  return <form className="space-y-4 text-sm" onSubmit={event => {
    event.preventDefault();
    if (valid) review({ action: "invite", name: name.trim(), projectId, role, ttlHours });
  }}>
    <label className="block">Person or agent
      <input className="sy-field mt-1.5" name="name" value={name} onChange={e => setName(e.target.value)}
        placeholder="Release assistant" required maxLength={80} autoComplete="off" />
    </label>
    {containsSwitchyardCredential(name) && <p className="text-danger" role="alert">Remove the credential from the name.</p>}
    <label className="block">Project
      <select className="sy-field mt-1.5" value={projectId} onChange={e => setProjectId(e.target.value)} required>
        <option value="">Choose a project</option>
        {projects.map(p => <option key={p.projectId} value={p.projectId}>{projectLabel(projects, p.projectId)}</option>)}
      </select>
    </label>
    <div className="grid grid-cols-2 gap-3">
      <label>Role
        <select className="sy-field mt-1.5" value={role} onChange={e => setRole(e.target.value === "operator" ? "operator" : "viewer")}>
          <option value="viewer">Viewer</option>
          <option value="operator">Operator</option>
        </select>
      </label>
      <label>Expires in
        <select className="sy-field mt-1.5" value={ttlHours} onChange={e => setHours(Number(e.target.value))}>
          {Array.from(durations, ([hours, label]) => <option key={hours} value={hours}>{label}</option>)}
        </select>
      </label>
    </div>
    {role === "viewer" ? <p className="sy-muted">Viewers can check project jobs through the CLI or MCP. Device pairing stays separate.</p>
      : <p className="text-warn">Operators can stop pooled apps and delete teammates’ saved data.</p>}
    <div className="flex justify-end"><button className="sy-primary" disabled={!valid}>Review access</button></div>
  </form>;
}

export function TeamDialog({ projects, panel, busy, change, perform }: {
  projects: Projects; panel: Panel; busy: boolean; change: (panel?: Panel) => void;
  perform: (input: Invite | { action: "revoke"; id: string }) => void;
}) {
  const close = () => change();
  if (panel.type === "invite") return <Dialog title="Invite a teammate" close={close}>
    <Invitation projects={projects} draft={panel.draft} review={invite => change({ type: "review", invite })} />
  </Dialog>;
  if (panel.type === "changed") return <Dialog title="Access changed" close={close}>
    <p className="sy-muted">Check the current grant. Revoke any token you couldn’t save before inviting again.</p>
  </Dialog>;

  const grant = panel.type === "revoke" ? panel.member : panel.invite;
  const title = panel.type === "review" ? "Review access" : panel.type === "issued" ? "Save the project token" : "Revoke access?";
  return <Dialog title={title} close={close}>
    <div className="space-y-4 text-sm wrap-anywhere">
      <div className="border-b border-border pb-4">
        <p className="font-medium">{grant.name} · {projectLabel(projects, grant.projectId)}</p>
        <p className="mt-1 text-fg-muted">{roles[grant.role]} · {panel.type === "review"
          ? "Expires in " + durations.get(panel.invite.ttlHours)
          : <>Expires <DateLabel at={panel.type === "issued" ? panel.receipt.expiresAt : panel.member.expiresAt} /></>}</p>
      </div>
      {panel.type === "review" && <>
        {grant.role === "viewer"
          ? <p>Viewers can check project job status. AI replies stay with the requester.</p>
          : <ul className="list-disc space-y-2 pl-5">
            <li>Operators can send prompts and start or cancel pooled jobs.</li>
            <li>They can move or resume pooled apps and send requests that read or change app data.</li>
            <li className="text-warn">Stopping a pooled app deletes its saved data, even if a teammate started it.</li>
          </ul>}
        <p className="sy-muted">Anyone with this token can use the role until it expires or you revoke it. You’ll see the token only once.</p>
        <div className="flex flex-wrap justify-end gap-2">
          <button className="sy-button" disabled={busy} onClick={() => change({ type: "invite", draft: panel.invite })}>Back</button>
          <button className="sy-primary" disabled={busy} onClick={() => perform(panel.invite)}>
            {busy ? "Creating…" : "Create access token"}
          </button>
        </div>
      </>}
      {panel.type === "issued" && <>
        <p>Copy this token now and share it privately. You can’t view it again after closing.</p>
        <CopyValue label="project token" value={panel.receipt.token} privateValue />
        <p className="sy-muted">The recipient should store it as <code>SWITCHYARD_TEAM_TOKEN</code> in their secret manager.</p>
        <details>
          <summary className="py-2 text-brand">Connect an MCP client</summary>
          <CopyValue label="MCP command" value={"switchyard mcp team --url " + window.location.origin} />
        </details>
        <div className="flex justify-end"><button className="sy-button" onClick={close}>Done</button></div>
      </>}
      {panel.type === "revoke" && <>
        <p>Access ID {panel.member.id.slice(0, 8)} ends immediately. Previously submitted jobs will continue.</p>
        <div className="flex flex-wrap justify-end gap-2">
          <button className="sy-button" disabled={busy} onClick={close}>Cancel</button>
          <button className="sy-button text-danger" disabled={busy}
            onClick={() => perform({ action: "revoke", id: panel.member.id })}>{busy ? "Revoking…" : "Revoke access"}</button>
        </div>
      </>}
    </div>
  </Dialog>;
}
