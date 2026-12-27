"use client";

import { useState } from "react";
import { ArrowRightLeft, ArrowUpRight, Check, Copy, Database } from "lucide-react";
import type { DeviceAction, DeviceSnapshot, Job } from "@/lib/devices/types";
import { Dialog } from "./shared";

type Props = {
  job: Job;
  data: DeviceSnapshot;
  busy: boolean;
  submit: (input: DeviceAction) => Promise<boolean>;
};

function size(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 ** 2) return Math.ceil(bytes / 1024) + " KiB";
  return (bytes / 1024 ** 2).toFixed(1) + " MiB";
}

export function SavedData({ job }: { job: Job }) {
  if (!job.savedAt) return <p className="text-xs text-fg-muted">No save yet</p>;
  return <p className="flex items-center gap-1.5 text-xs text-fg-muted">
    <Database size={14} className="shrink-0" aria-hidden />
    <span>Saved <code>/data</code> · <time title={new Date(job.savedAt).toLocaleString()}>
      {new Date(job.savedAt).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })}</time>
      {job.savedBytes !== undefined && " · " + size(job.savedBytes) + " compressed"}</span>
  </p>;
}

export function MoveDialog({ job, data, busy, submit, close }: Props & { close: () => void }) {
  // Keep the exact choice across inventory refreshes. If that host goes
  // offline, never silently send the app's files to a different computer.
  const [choice, setChoice] = useState(job.pooled ? "pool" : "");
  // A busy internal job may also occupy a slot. The dashboard rechecks
  // capacity and project access at the time of the move.
  const occupied = (id: string) => data.jobs.filter(item => item.deviceId === id &&
    (item.status === "running" || item.status === "ready")).length;
  const candidates = data.devices.filter(device => device.id !== job.deviceId && device.status === "online" &&
    device.projectIds.includes(job.projectId) && device.roles.includes("host") &&
    device.machine.docker && device.machine.portable && occupied(device.id) < device.machine.slots);
  const pool = choice === "pool";
  const canPool = job.pooled && candidates.some(device => device.roles.includes("pool"));
  const available = pool ? canPool : candidates.some(device => device.id === choice);
  return <Dialog title={"Move " + job.label} close={close}>
    <p className="sy-muted mb-4">The app pauses while Switchyard saves its files and databases in <code>/data</code>.
      The new computer will receive that data. Your link stays the same.</p>
    {candidates.length ? <form className="space-y-4" onSubmit={event => {
      event.preventDefault();
      if (!available || busy) return;
      close();
      void submit({ action: "move", jobId: job.id, ...(pool ? {} : { deviceId: choice }) });
    }}>
      <label className="block text-sm">Destination
        <select required value={choice} onChange={event => setChoice(event.target.value)} className="sy-field mt-1 min-h-11">
          {!job.pooled && <option value="">Choose a computer</option>}
          {job.pooled && <option value="pool" disabled={!canPool}>
            {canPool ? "Another computer in the shared pool" : "No other pool host available"}
          </option>}
          {candidates.map(device => <option key={device.id} value={device.id}>
            {device.name} · {device.fingerprint}
          </option>)}
          {choice && !pool && !available && <option value={choice} disabled>Device unavailable</option>}
        </select>
      </label>
      {!available && <p className="sy-muted" role="status">Choose an available computer to move this app.</p>}
      {job.pooled && !pool && <p className="text-sm text-warn">Choosing a computer takes this app out of the pool.
        Project operators will lose access to send requests, move, resume or stop it.</p>}
      <button className="sy-primary min-h-11 w-full bg-brand font-semibold text-bg enabled:hover:bg-brand/90"
        disabled={busy || !available}><ArrowRightLeft size={16} aria-hidden />Move app</button>
    </form> : <div className="space-y-4">
      <p className="sy-muted">No other compatible computer is available. Free a slot or enable Host apps for this project on another portable Docker host.</p>
      <a href="#machines" className="sy-button min-h-11" onClick={close}>Manage computers</a>
    </div>}
  </Dialog>;
}

export function MoveApp(props: Props) {
  const { job, busy } = props;
  const [move, setMove] = useState(false);
  if (job.status !== "ready" || job.moving) return null;
  return <>
    <button className="sy-button min-h-11" disabled={busy} onClick={() => setMove(true)}>
      <ArrowRightLeft size={16} aria-hidden />Move
    </button>
    {move && <MoveDialog {...props} close={() => setMove(false)} />}
  </>;
}

export function PortableApp({ path }: { path: string }) {
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  return <>
    <a href={path} className="sy-primary min-h-11 border border-border-strong bg-surface text-fg hover:bg-surface-hover"
      target="_blank" rel="noopener noreferrer" title="Requires dashboard access">
      Open app <ArrowUpRight size={16} aria-hidden />
    </a>
    <button className="sy-button min-h-11 min-w-11 border-transparent bg-transparent px-2 text-fg-muted"
      aria-label="Copy app link" title="Copy app link" onClick={async () => {
      try { await navigator.clipboard.writeText(window.location.origin + path); setCopied("copied"); }
      catch { setCopied("failed"); }
    }}>
      {copied === "copied" ? <Check size={16} className="text-ok" /> : <Copy size={16} />}
    </button>
    {copied !== "idle" && <p role="status" className="sy-muted order-last basis-full">{copied === "copied"
      ? "Link copied. Open it while signed in to Switchyard."
      : "Clipboard unavailable. Copy the link from Open app."}</p>}
  </>;
}
