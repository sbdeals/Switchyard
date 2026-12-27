"use client";

import { useId, useRef, useState } from "react";
import { ArrowUpRight, Box, ChevronDown, LoaderCircle, Play, Sparkles } from "lucide-react";
import { appLink } from "@/lib/devices/app-link";
import type { DeviceSnapshot, Job, Task } from "@/lib/devices/types";
import { computerLabel, StartJob, type WorkProps } from "./StartJob";
import { MoveApp, PortableApp, SavedData } from "./PortableApp";
import { CopyValue, Dialog, errorMessage, request } from "./shared";

function PreviewLink({ url, host, job }: { url: string; host: string; job: Job }) {
  const [confirm, setConfirm] = useState(false);
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const local = new URL(url).hostname === "127.0.0.1";
  async function check() {
    setChecking(true);
    setNotice("");
    try {
      // The new host can become ready between two inventory polls. A port
      // from a retired lease might already belong to another application.
      const current = await request<DeviceSnapshot>("/api/devices");
      if (!current.jobs.some(item => item.id === job.id && item.status === "ready" &&
        item.url === url && item.deviceId === job.deviceId)) {
        setNotice("The preview moved or stopped. Check Recent jobs for the latest link.");
        return false;
      }
      // Polling unmounts this control if the host or address changes.
      return !!trigger.current?.isConnected;
    } catch (error) {
      setNotice(errorMessage(error));
      return false;
    } finally {
      setChecking(false);
    }
  }
  async function open() {
    setConfirm(false);
    // Reserve the tab during the click so popup blockers don't prevent a
    // slow check. Never navigate to a port just because it was ready when
    // the confirmation dialog opened.
    const tab = window.open("about:blank", "_blank");
    if (!tab) {
      setNotice("Allow pop-ups for Switchyard to open the preview.");
      return;
    }
    tab.opener = null;
    tab.document.title = "Checking preview…";
    tab.document.body.textContent = "Checking that the preview is still on " + host + "…";
    const link = tab.document.createElement("a");
    link.href = url;
    link.rel = "noopener noreferrer";
    link.referrerPolicy = "no-referrer";
    if (await check()) link.click();
    else tab.close();
  }
  return <>
    <button ref={trigger} className="sy-button min-h-11 min-w-0 border-border-strong" disabled={checking} onClick={async () => {
      if (await check()) setConfirm(true);
    }}>
      {checking ? "Checking link…" : "Preview on " + host}
    </button>
    {notice && <p role="status" className="sy-muted order-last basis-full">{notice}</p>}
    {confirm && <Dialog title={local ? "Open on " + host : "Open a private network preview"} close={() => setConfirm(false)}>
      <p className="sy-muted mb-3">{local
        ? "This link only works on " + host + ". Copy it to that computer or open it here if you’re already there."
        : "This preview runs on " + host + ". Open it from the same trusted private network."}</p>
      <CopyValue value={url} label="preview link" />
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <button className="sy-button min-h-11" onClick={() => setConfirm(false)}>Close</button>
        <button className="sy-primary min-h-11 bg-brand font-semibold text-bg enabled:hover:bg-brand/90" onClick={open}>
          Open preview <ArrowUpRight size={16} aria-hidden />
        </button>
      </div>
    </Dialog>}
  </>;
}

export { workPlacement } from "./StartJob";

export function Work({ initialDeviceId, ...props }: WorkProps & { initialDeviceId?: string }) {
  const { data, busy } = props;
  const [start, setStart] = useState<{ kind: Task["kind"]; initialDeviceId?: string } | undefined>(
    initialDeviceId ? { kind: "app", initialDeviceId } : undefined);
  const [filter, setFilter] = useState("");
  const [notice, setNotice] = useState("");
  const selected = data.projects.some(p => p.projectId === filter) ? filter : "";
  const jobs = data.jobs.filter(job => !selected || job.projectId === selected);
  function open(kind: Task["kind"]) {
    setNotice("");
    setStart({ kind });
  }
  return <section aria-label="Jobs" className="min-w-0 wrap-anywhere">
    <div className="mb-4 flex flex-wrap items-center gap-3">
      <h2 className="mr-auto text-lg font-semibold tracking-tight">Recent jobs</h2>
      {data.projects.length > 1 && <select className="sy-field min-h-11 sm:w-48" aria-label="Filter jobs by project"
        value={selected} onChange={event => { setFilter(event.target.value); setNotice(""); }}>
        <option value="">All projects</option>
        {data.projects.map(p => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
      </select>}
      <div className="flex w-full flex-wrap gap-2 sm:w-auto">
        <button className="sy-button min-h-11 grow border-border-strong bg-transparent"
          aria-haspopup="dialog" disabled={busy} onClick={() => open("ai")}>
          <Sparkles aria-hidden size={16} />AI request
        </button>
        <button className="sy-primary min-h-11 grow bg-brand font-semibold text-bg enabled:hover:bg-brand/90"
          aria-haspopup="dialog" disabled={busy} onClick={() => open("app")}>
          <Box aria-hidden size={16} />App preview
        </button>
      </div>
    </div>
    {notice && <p role="status" className="mb-3 text-sm text-ok">{notice}</p>}
    {jobs.length ? <div className="divide-y divide-border border-y border-border">
      {jobs.map(job => <JobRow {...props} job={job} key={job.id} submit={input => {
        setNotice("");
        return props.submit(input);
      }} />)}
    </div> : <div className="rounded-card border border-border bg-bg-elevated px-5 py-8 text-center">
      <h3 className="font-medium">{selected ? "No jobs for this project" : "No jobs yet"}</h3>
      <p className="sy-muted mt-1">Your preview links and AI replies will appear here.</p>
    </div>}
    {start && <StartJob {...props} {...start} filter={selected} close={() => setStart(undefined)} sent={projectId => {
      setStart(undefined);
      if (selected) setFilter(projectId);
      setNotice(start.kind === "app" ? "Preview requested." : "AI request sent.");
    }} />}
  </section>;
}

function JobRow({ data, job, busy, submit }: WorkProps & { job: Job }) {
  const [expanded, setExpanded] = useState(false);
  const [stop, setStop] = useState(false);
  const details = useId();
  const link = appLink(job);
  const app = job.kind === "app";
  const active = ["queued", "running", "ready"].includes(job.status);
  const portableLink = active && job.portable && !job.paused && link;
  const project = data.projects.find(p => p.projectId === job.projectId);
  const device = data.devices.find(d => d.id === job.deviceId);
  const host = device && computerLabel(device, data.devices);
  const Icon = app ? Box : Sparkles;
  const status = job.paused ? "Paused" : job.moving ? "Moving…" : job.status;
  const color = job.paused ? "text-warn" : job.moving ? "text-brand" : job.status === "failed" ? "text-danger"
    : ["ready", "done"].includes(job.status) ? "text-ok" : "text-fg-muted";
  return <article aria-label={job.label} className="sy-enter min-w-0 space-y-3 py-5">
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 md:grid-cols-[minmax(0,1fr)_6.5rem_minmax(0,18rem)]">
      <div className="flex min-w-0 items-center gap-3">
        <Icon className="hidden shrink-0 text-fg-muted sm:block" size={22} aria-hidden />
        <div className="min-w-0 space-y-1">
          <h3 className="font-semibold">{job.label}</h3>
          <p className="sy-muted">{project?.name ?? "Former project"}
            {job.deviceId && " · " + (host ?? "Former computer")}
            {" · "}{app ? job.portable ? "Portable" : "Direct preview" : "AI request"}</p>
          {job.portable && active && <SavedData job={job} />}
        </div>
      </div>
      <span role="status" className={"flex items-center gap-2 text-sm font-medium capitalize " + color}>
        {job.moving ? <LoaderCircle size={15} aria-hidden className="motion-safe:animate-spin" />
          : <span aria-hidden className="size-[7px] rounded-full bg-current ring-4 ring-current/10" />}{status}
      </span>
      <div className="col-span-2 flex min-w-0 flex-wrap items-center gap-2 md:col-span-1 md:justify-end">
        {active && job.paused && job.portable && <button className="sy-button min-h-11 border-border-strong" disabled={busy}
          onClick={() => void submit({ action: "resume", jobId: job.id })}>
          <Play size={16} aria-hidden />Resume
        </button>}
        {portableLink && <PortableApp path={portableLink} />}
        {link && !job.portable && job.status === "ready" && <PreviewLink key={job.deviceId + "/" + link} job={job} url={link}
          host={host ?? "the host computer"} />}
        <button className="sy-button min-h-11 border-transparent bg-transparent px-2 text-brand"
          aria-expanded={expanded} aria-controls={details} onClick={() => setExpanded(!expanded)}>
          {job.result ? expanded ? "Hide reply" : "View reply" : "Details"}
          <ChevronDown aria-hidden size={15} className={expanded ? "rotate-180" : undefined} />
        </button>
      </div>
    </div>
    {job.paused && <p className="sy-muted">Project verification expired. Resume to use the same link and saved data.</p>}
    {job.moving && <p className="sy-muted">{job.status === "queued"
      ? "Waiting for a compatible host. Switchyard will restore the latest save at this link."
      : "Your app will reconnect at the same link."}</p>}
    {job.error && <p className="sy-muted">{job.error}</p>}
    <div id={details} hidden={!expanded} className="space-y-3 rounded-lg bg-surface p-4">
      <p className="sy-muted">Requested <time dateTime={new Date(job.createdAt).toISOString()}>
        {new Date(job.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</time></p>
      {job.result && <p className="max-h-72 overflow-auto text-sm whitespace-pre-wrap">{job.result}</p>}
      {job.error && <p className="sy-muted">{app ?
        "Check the port and allowed images. The app must support an unprivileged, read-only container." :
        "Check that the model is loaded on an approved computer."}</p>}
      {active && app && (job.portable ? <p className="sy-muted">
        Signed-in admins can open this link. Only the latest save in <code>/data</code> moves with the app.
        {job.pooled && " Project operators can send requests, move, resume and stop this app."}
      </p> : <p className="sy-muted">Direct preview only. Files won’t move to another computer and the link can change.</p>)}
      {active && <div className="flex flex-wrap items-center gap-2">
        {portableLink && <MoveApp key={[job.deviceId, job.status, job.moving, job.pooled].join("/")}
          job={job} data={data} busy={busy} submit={submit} />}
        <button className="sy-button ml-auto min-h-11" onClick={() => setStop(true)} disabled={busy}>
          {job.portable ? "Stop app" : job.status === "ready" ? "Stop preview" : "Cancel job"}
        </button>
      </div>}
    </div>
    {active && stop && <Dialog title={(app ? "Stop " : "Cancel ") + job.label + "?"} close={() => setStop(false)}>
      <p className="sy-muted mb-4">{job.portable
        ? <>This closes the link and permanently deletes the saved files and SQLite databases in <code>/data</code>.</>
        : "This cancels the job and closes any preview link."}</p>
      <div className="flex flex-wrap justify-end gap-2">
        <button className="sy-button min-h-11" onClick={() => setStop(false)}>Go back</button>
        <button className="sy-button min-h-11 border-danger text-danger" disabled={busy} onClick={() => {
          setStop(false);
          void submit({ action: "cancel", jobId: job.id });
        }}>{job.portable ? "Stop and delete saved data" : app ? "Confirm stop" : "Confirm cancellation"}</button>
      </div>
    </Dialog>}
  </article>;
}
