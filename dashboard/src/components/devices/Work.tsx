"use client";

import { useRef, useState } from "react";
import { ArrowUpRight, Box, LoaderCircle, Play, Send, Sparkles } from "lucide-react";
import { appLink } from "@/lib/devices/app-link";
import type { DeviceAction, DeviceSnapshot, Job, Task } from "@/lib/devices/types";
import { PortableApp, SavedData } from "./PortableApp";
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
        setNotice("The preview moved or stopped. Check Recent work for the latest link.");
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
    <button ref={trigger} className="sy-primary" disabled={checking} onClick={async () => {
      if (await check()) setConfirm(true);
    }}>
      {checking ? "Checking link…" : "Preview on " + host}
    </button>
    {notice && <p role="status" className="sy-muted">{notice}</p>}
    {confirm && <Dialog title={local ? "Open on " + host : "Open a private network preview"} close={() => setConfirm(false)}>
      <p className="sy-muted mb-3">{local
        ? "This link only works on " + host + ". Copy it to that computer or open it here if you’re already there."
        : "This preview runs on " + host + ". Open it from the same trusted private network."}</p>
      <CopyValue value={url} label="preview link" />
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <button className="sy-button" onClick={() => setConfirm(false)}>Close</button>
        <button className="sy-primary" onClick={open}>Open preview <ArrowUpRight size={16} /></button>
      </div>
    </Dialog>}
  </>;
}

export function workPlacement(devices: DeviceSnapshot["devices"], projectId: string, kind: Task["kind"], target: string) {
  const app = kind === "app";
  const approved = devices.filter(d => ["online", "offline", "draining"].includes(d.status) &&
    d.projectIds.includes(projectId) && (app ? d.roles.includes("host") && d.machine.docker : d.machine.models.length > 0));
  // Determine the pool's mode from grants before checking health. A portable
  // host going offline must never make a direct preview the implicit choice.
  const shared = approved.filter(d => d.roles.includes("pool"));
  const portablePool = app && shared.some(d => d.machine.portable);
  const pool = shared.filter(d => d.status === "online" && (!portablePool || d.machine.portable));
  const direct = approved.filter(d => d.status === "online" && (app || d.roles.includes("delegate")));
  const available = target ? direct.filter(d => d.id === target) : pool;
  const portable = target ? app && approved.some(d => d.id === target && d.machine.portable) : portablePool;
  return { pool, direct, available, portable };
}

export function Work({ data, busy, submit }: {
  data: DeviceSnapshot; busy: boolean; submit: (input: DeviceAction) => Promise<boolean>;
}) {
  const [projectId, setProject] = useState(data.projects.length === 1 ? data.projects[0].projectId : "");
  const [kind, setKind] = useState<Task["kind"]>("app");
  const [target, setTarget] = useState("");
  const [model, setModel] = useState("");
  const [prompt, setPrompt] = useState("");
  const [image, setImage] = useState("");
  const [port, setPort] = useState("80");
  const [stop, setStop] = useState<Job>();
  const [notice, setNotice] = useState("");
  const app = kind === "app";
  const { pool, direct, available, portable } = workPlacement(data.devices, projectId, kind, target);
  const models = [...new Set(available.flatMap(d => d.machine.models))];
  const valid = data.projects.some(p => p.projectId === projectId) && available.length > 0 &&
    (app ? !!image.trim() : !!prompt.trim() && models.includes(model));
  const jobs = data.jobs.filter(j => !projectId || j.projectId === projectId);
  const active = (job: Job) => ["queued", "running", "ready"].includes(job.status);
  return <div className="grid items-start gap-5 lg:grid-cols-[minmax(19rem,25rem)_1fr]">
    <form className="sy-card space-y-4" onSubmit={async event => {
      event.preventDefault();
      if (!valid || busy) return;
      const task: Task = app ? { kind, image: image.trim(), port: Number(port) } : { kind, model, prompt };
      setNotice("");
      if (await submit({ action: "run", projectId, deviceId: target || undefined, task, ...(portable && { portable: true }) })) {
        setPrompt(""); setNotice("Request received. Follow its progress in Recent work.");
      }
    }}>
      <h2 className="font-semibold">Send work</h2>
      <label className="block text-sm">Project
        <select className="sy-field mt-1" value={projectId} onChange={e => {
          setProject(e.target.value); setTarget(""); setModel(""); setNotice("");
        }} required>
          <option value="">Choose a project</option>
          {data.projects.map(p => <option value={p.projectId} key={p.projectId}>{p.name}</option>)}
        </select>
      </label>
      <div className="flex flex-wrap gap-2">
        {(["app", "ai"] as const).map(id => <button type="button" key={id} aria-pressed={id === kind}
          className="sy-button flex-1 aria-pressed:border-brand aria-pressed:bg-brand-soft aria-pressed:text-brand"
          onClick={() => { setKind(id); setTarget(""); setModel(""); setNotice(""); }}>
          {id === "app" ? <><Box size={16} />App preview</> : <><Sparkles size={16} />AI request</>}
        </button>)}
      </div>
      {projectId && <label className="block text-sm">Run on
        <select className="sy-field mt-1" value={target} onChange={e => { setTarget(e.target.value); setModel(""); }}>
          <option value="">Shared pool ({pool.length} online)</option>
          {direct.map(d => <option key={d.id} value={d.id}>{d.name}{app && (d.machine.portable ? " · Portable" : " · Direct")}</option>)}
          {target && !available.length && <option value={target} disabled>Device unavailable</option>}
        </select>
      </label>}
      {projectId && !available.length && <p className="sy-muted">
        {portable && !target ? "No portable host in the pool is online. Wait for one or choose a computer directly." :
          direct.length ? "Choose an online computer above." :
          <>No compatible device online. <a className="text-brand underline" href="#machines">Manage computers</a> to enable {app ? "Docker hosting" : "a local model"} for this project.</>}
      </p>}
      {app ? <>
        <label className="block text-sm">Docker Hub image
          <input className="sy-field mt-1" value={image} onChange={e => setImage(e.target.value)} placeholder="nginx:alpine" required />
        </label>
        <label className="block text-sm">Container HTTP port
          <input type="number" className="sy-field mt-1" min={1} max={65535} value={port} onChange={e => setPort(e.target.value)} required />
        </label>
        <p className="sy-muted">Try <button type="button" className="text-brand underline" onClick={() => { setImage("nginx:alpine"); setPort("80"); }}>nginx:alpine</button> or use an image allowed by the host. Apps have no outbound network.</p>
        {!!available.length && (portable ? <details className="sy-muted">
          <summary>One link and saved data across moves</summary>
          <p className="mt-2">Keep files and SQLite databases in <code>/data</code> (up to 32 MiB, 16 MiB compressed).
            If a computer goes offline, Switchyard restores the last save on a compatible host. Open the link while signed in.</p>
        </details> : <p className="sy-muted">Direct preview only. The link changes when the host changes and files won’t move with it.</p>)}
      </> : <>
        <label className="block text-sm">Local model
          <select className="sy-field mt-1" value={model} onChange={e => setModel(e.target.value)} required>
            <option value="">Choose a model</option>
            {models.map(id => <option key={id}>{id}</option>)}
          </select>
        </label>
        <label className="block text-sm">Prompt
          <textarea className="sy-field mt-1" rows={4} value={prompt} onChange={e => setPrompt(e.target.value)} maxLength={16000} required />
        </label>
        <p className="sy-muted">The selected computer or an approved replacement will see the prompt. Leave out secrets.</p>
      </>}
      <button className="sy-primary w-full" disabled={busy || !valid}><Send size={16} />{app ? "Start preview" : "Send request"}</button>
      <p role="status" className="text-sm text-ok">{notice}</p>
    </form>
    <section className="min-w-0 space-y-3">
      <h2 className="font-semibold">Recent work</h2>
      {!jobs.length && <div className="sy-card sy-muted">Your app links, progress and AI replies will appear here.</div>}
      {jobs.map(job => {
        const link = appLink(job);
        return <article className="sy-card sy-enter space-y-2" key={job.id}>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="mr-auto font-medium">{job.label}</h3>
            <span role="status" className={"flex items-center gap-1.5 text-sm capitalize " + (job.moving ? "text-brand" : job.status === "failed" ? "text-danger" :
              ["ready", "done"].includes(job.status) ? "text-ok" : "text-fg-muted")}>
              {job.paused ? <span className="text-warn">Paused</span> : job.moving
                ? <><LoaderCircle size={15} aria-hidden className="motion-safe:animate-spin" />Moving…</> : job.status}
            </span>
          </div>
          <p className="text-xs text-fg-muted">{data.projects.find(p => p.projectId === job.projectId)?.name}
            {job.deviceId && " · " + (data.devices.find(d => d.id === job.deviceId)?.name ?? "Former device")}
            {" · "}<time title={new Date(job.createdAt).toLocaleString()}>
              {new Date(job.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</time></p>
          {job.portable && active(job) && <SavedData job={job} />}
          {job.paused && <p className="sy-muted">Project verification expired. The app stays stopped until you resume it.
            It will use the same link and saved data.</p>}
          {job.moving && <p className="sy-muted">{job.status === "queued"
            ? "Waiting for a compatible host. Switchyard will restore the latest save at this link."
            : "Your app will reconnect at the same link."}</p>}
          {job.result && <p className="max-h-72 overflow-auto rounded-lg bg-surface p-3 text-sm whitespace-pre-wrap">{job.result}</p>}
          {job.error && <p className="sy-muted">{job.error} {job.kind === "app" ?
            "Check the port and the host’s allowed images. The app must support an unprivileged, read-only container." :
            "Check that the model is loaded on an approved device."}</p>}
          {active(job) && <div className="flex flex-wrap gap-2">
            {job.paused && job.portable && <button className="sy-primary" disabled={busy}
              onClick={() => void submit({ action: "resume", jobId: job.id })}>
              <Play size={16} aria-hidden />Resume
            </button>}
            {link && job.portable && !job.paused && <PortableApp key={[job.deviceId, job.moving, job.pooled].join("/")}
              job={job} data={data} path={link} busy={busy} submit={submit} />}
            {link && !job.portable && job.status === "ready" && <PreviewLink key={job.deviceId + "/" + link} job={job} url={link}
              host={data.devices.find(d => d.id === job.deviceId)?.name ?? "the host computer"} />}
            <button className="sy-button ml-auto" onClick={() => setStop(job)} disabled={busy}>
              {job.portable ? "Stop app" : job.status === "ready" ? "Stop preview" : "Cancel"}
            </button>
          </div>}
        </article>;
      })}
    </section>
    {stop && <Dialog title={"Stop " + stop.label + "?"} close={() => setStop(undefined)}>
      <p className="sy-muted mb-4">{stop.portable
        ? <>This closes the link and permanently deletes the saved files and databases in <code>/data</code>.</>
        : "This cancels the job and closes any preview link."}</p>
      <button className="sy-primary" disabled={busy} onClick={() => {
        setStop(undefined); setNotice(""); void submit({ action: "cancel", jobId: stop.id });
      }}>Confirm stop</button>
    </Dialog>}
  </div>;
}
