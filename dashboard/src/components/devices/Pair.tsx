"use client";

import { useEffect, useState } from "react";
import { Boxes, CircuitBoard, Clock3, Layers, ShieldCheck } from "lucide-react";
import { secureDashboardOrigin } from "@/lib/device-transport";
import type { Device, DeviceAction, DeviceInvitation, DeviceSnapshot, Role } from "@/lib/devices/types";
import { CopyValue } from "./shared";

const primary = "sy-primary min-h-11 w-full bg-brand font-semibold text-bg enabled:hover:bg-brand/90";
const modelChoices = {
  Ollama: " --ollama http://127.0.0.1:11434",
  "LM Studio": " --openai http://127.0.0.1:1234/v1",
  "llama.cpp": " --openai http://127.0.0.1:8080/v1",
  vLLM: " --openai http://127.0.0.1:8000/v1",
};

type PairProps = Partial<DeviceInvitation> & {
  busy: boolean;
  generate: () => void;
  close: () => void;
  review?: (device: Device) => void;
  pending: Device[];
};

// Recalculate from the deadline after a background tab wakes up.
function useDeadline(expiresAt?: number) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (expiresAt === undefined || expiresAt <= now) return;
    const tick = () => setNow(Date.now());
    const timer = setTimeout(tick, Math.min(1000, expiresAt - Date.now()));
    window.addEventListener("focus", tick);
    return () => { clearTimeout(timer); window.removeEventListener("focus", tick); };
  }, [expiresAt, now]);
  return expiresAt === undefined ? undefined : Math.max(0, Math.ceil((expiresAt - now) / 1000));
}

function Countdown({ seconds }: { seconds: number }) {
  return <span role="timer" className="inline-flex items-center gap-1.5 text-sm font-medium text-fg-muted tabular-nums">
    <Clock3 size={15} aria-hidden />{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")} left
  </span>;
}

export function platformName(platform: string) {
  if (platform === "win32") return "Windows";
  if (platform === "darwin") return "macOS";
  if (platform === "linux") return "Linux";
  return platform;
}

function Identity({ device }: { device: Device }) {
  const { platform, ip, cpus } = device.machine;
  return <div className="wrap-anywhere">
    <h3 className="font-semibold"><bdi>{device.name}</bdi></h3>
    <p className="sy-muted"><bdi>{platformName(platform)}</bdi> · {ip} · {cpus} CPUs</p>
    <p className="mt-2 font-mono text-base font-medium tracking-wide text-brand">{device.fingerprint}</p>
  </div>;
}

export function Pair({ code, deviceId, expiresAt, busy, generate, close, pending, review }: PairProps) {
  const [apps, setApps] = useState(false);
  const [ai, setAi] = useState(false);
  const [model, setModel] = useState<keyof typeof modelChoices>("Ollama");
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  if (!secureDashboardOrigin(origin)) return <p className="sy-muted" role="alert">
    Open Switchyard over HTTPS or use a loopback tunnel before pairing a remote computer.
  </p>;
  if (busy) return <p role="status" className="sy-muted">Creating a pairing code…</p>;
  const device = pending.find(d => d.id === deviceId);
  if (device || (deviceId && !code)) return <PairResult key={deviceId} device={device} close={close} review={review} />;
  if (code && expiresAt !== undefined) {
    const command = "switchyard join " + origin + (apps ? " --allow-apps" : "") + (ai ? modelChoices[model] : "");
    return <Join key={deviceId} command={command} code={code} expiresAt={expiresAt} generate={generate}
      local={["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname)} />;
  }
  return <div className="space-y-4 text-sm">
    <fieldset>
      <legend className="mb-2 font-medium">What can this computer share?</legend>
      <div className="divide-y divide-border border-y border-border">
        <label className="flex min-h-12 cursor-pointer items-center gap-3">
          <input type="checkbox" checked={apps} onChange={e => setApps(e.target.checked)} />
          App hosting with Docker
        </label>
        <label className="flex min-h-12 cursor-pointer items-center gap-3">
          <input type="checkbox" checked={ai} onChange={e => setAi(e.target.checked)} />
          A local model
        </label>
      </div>
      {ai && <label className="sy-label mt-3">Local AI to share
        <select className="sy-field mt-1" value={model} onChange={e => setModel(e.target.value as keyof typeof modelChoices)}>
          {Object.keys(modelChoices).map(name => <option key={name}>{name}</option>)}
        </select>
      </label>}
    </fieldset>
    <p className="sy-muted">{!apps && !ai && "Leave both off to monitor health only. "}The code lasts 10 minutes. You approve projects after pairing. The computer gets no dashboard access.</p>
    <button className={primary} onClick={generate}>Get code</button>
  </div>;
}

function Join({ command, local, code, expiresAt, generate }: Pick<DeviceInvitation, "code" | "expiresAt"> & {
  command: string; local: boolean; generate: () => void;
}) {
  const seconds = useDeadline(expiresAt);
  if (!seconds) return <div className="space-y-4 text-sm">
    <p className="sy-muted" role="status">This pairing code expired. Get a fresh code for the same setup.</p>
    <button className={primary} onClick={generate}>Get new code</button>
  </div>;
  return <div className="space-y-5 text-sm" onClickCapture={event => {
    // Do not reveal or copy an expired secret while background timers are delayed.
    if (expiresAt <= Date.now()) event.stopPropagation();
  }}>
    <div>
      <h3 className="font-medium">1. Run this on the computer you’re pairing</h3>
      <CopyValue value={command} label="join command" />
      <p className="sy-muted">Use the matching Switchyard CLI and keep the terminal open.</p>
      {local && <p className="mt-2 text-warn">This is a local address. On another computer, forward this port through SSH or use the dashboard’s HTTPS address.</p>}
    </div>
    <div>
      <div className="flex flex-wrap items-center justify-between gap-1">
        <h3 className="font-medium">2. Paste the code at the prompt</h3>
        <Countdown seconds={seconds} />
      </div>
      <CopyValue value={code} label="pairing code" privateValue />
      <p className="sy-muted">This code works once. Keep it private.</p>
    </div>
    <p className="sy-muted flex items-center gap-2" role="status">
      <span aria-hidden className="size-2 shrink-0 rounded-full bg-warn" />Waiting for this computer to connect…
    </p>
  </div>;
}

function PairResult({ device, review, close }: Pick<PairProps, "close" | "review"> & { device?: Device }) {
  const seconds = useDeadline(device?.status === "pending" ? device.expiresAt : undefined);
  if (!device || device.status !== "pending" || seconds === 0) return <div className="space-y-4 text-sm">
    <p className="sy-muted" role="status">{seconds === 0 || device?.status === "expired"
      ? "Approval expired. Pair the computer again." : "This computer is no longer awaiting approval."}</p>
    <button className="sy-button w-full" onClick={close}>Back to devices</button>
  </div>;
  return <div className="space-y-4 text-sm">
    <p className="sy-muted" role="status">This computer used your code. Compare its fingerprint with the one in the terminal before approving.</p>
    <Identity device={device} />
    {seconds !== undefined && <Countdown seconds={seconds} />}
    {review ? <button className={primary} onClick={() => {
      if (device.expiresAt === undefined || device.expiresAt > Date.now()) review(device);
    }}>Review device</button> : <button className="sy-button w-full" onClick={close}>Back to devices</button>}
  </div>;
}

export const roles = [
  { id: "host", label: "Host apps", detail: "Run approved images", Icon: Boxes },
  { id: "pool", label: "Share capacity", detail: "Take pooled jobs", Icon: Layers },
  { id: "delegate", label: "Receive AI work", detail: "Accept direct requests", Icon: CircuitBoard },
  { id: "failover", label: "Provide failover", detail: "Cover offline devices", Icon: ShieldCheck },
] as const;

function toggle<T>(list: T[], value: T): T[] {
  return list.includes(value) ? list.filter(v => v !== value) : [...list, value];
}

export function Membership({ device, projects, busy, submit }: {
  device: Device; projects: DeviceSnapshot["projects"]; busy: boolean; submit: (input: DeviceAction) => void;
}) {
  const pending = device.status === "pending";
  const [selected, setSelected] = useState<Role[]>(device.roles);
  const [ids, setIds] = useState(device.projectIds);
  const [verified, setVerified] = useState("");
  const [hours, setHours] = useState(!pending && device.expiresAt ? "keep" : "");
  const seconds = useDeadline(pending ? device.expiresAt : undefined);
  const identity = [device.id, device.fingerprint, device.machine.ip].join("/");
  const scoped = selected.length ? ids.filter(id => projects.some(p => p.projectId === id)) : [];
  const missingProject = selected.length > 0 && !scoped.length;
  const blocked = busy || missingProject || (pending && verified !== identity);
  if (seconds === 0 || device.status === "expired" || device.status === "revoked") {
    return <p role="alert" className="sy-muted">This membership has ended. Pair the computer again.</p>;
  }
  return <form className="space-y-3 text-sm" onSubmit={event => {
    event.preventDefault();
    if (blocked || (device.expiresAt !== undefined && device.expiresAt <= Date.now())) return;
    submit({ action: pending ? "approve" : "configure", deviceId: device.id, roles: selected, projectIds: scoped,
      ...(hours === "keep" ? { keepExpiry: true } : hours ? { ttlHours: Number(hours) } : {}) });
  }}>
    <div>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <Identity device={device} />
        {seconds !== undefined && <Countdown seconds={seconds} />}
      </div>
      {pending && <label className="mt-1 flex min-h-11 cursor-pointer items-center gap-2">
        <input required type="checkbox" checked={verified === identity} disabled={busy}
          onChange={e => setVerified(e.target.checked ? identity : "")} />
        The fingerprint matches the one in my terminal
      </label>}
    </div>
    <fieldset disabled={busy}>
      <legend className="sy-label">How should this device help?</legend>
      <div className="divide-y divide-border border-y border-border">
        {roles.map(({ id, label, detail, Icon }) => <label key={id}
          className="flex min-h-11 cursor-pointer items-center gap-3 py-1.5">
          <input type="checkbox" checked={selected.includes(id)} onChange={() => setSelected(toggle(selected, id))} />
          <span className="flex flex-1 flex-col min-[380px]:flex-row min-[380px]:flex-wrap min-[380px]:items-center min-[380px]:justify-between min-[380px]:gap-x-2">
            <span className="flex items-center gap-2 font-medium"><Icon size={16} aria-hidden className="hidden text-brand sm:block" />{label}</span>
            <span className="text-xs text-fg-muted">{detail}</span>
          </span>
        </label>)}
      </div>
      {!selected.length && <p className="sy-muted mt-2">Health only. This computer can’t receive work.</p>}
      {selected.includes("host") && !device.machine.docker && <p className="mt-2 text-warn">Restart the worker with --allow-apps to enable Docker.</p>}
      {(selected.includes("pool") || selected.includes("delegate") || selected.includes("failover")) && !device.machine.models.length &&
        <p className="sy-muted mt-2">No models detected. To accept AI tasks, restart with --ollama or --openai and a local model URL.</p>}
    </fieldset>
    {selected.length > 0 && <fieldset disabled={busy}>
      <legend className="sy-label">Projects that may send work</legend>
      <div className="flex max-h-28 flex-wrap gap-2 overflow-y-auto">
        {projects.map(p => <label key={p.projectId} className="sy-button min-h-11 cursor-pointer wrap-anywhere has-checked:border-brand">
          <input type="checkbox" checked={ids.includes(p.projectId)} onChange={() => setIds(toggle(ids, p.projectId))} />{p.name}
        </label>)}
      </div>
      <p className="sy-muted mt-2">{scoped.length ? "These projects can send prompts, app images and saved data to this computer."
        : projects.length ? "Choose at least one project or clear all roles to monitor health only."
        : "No projects available. Clear all roles to monitor health only."}</p>
    </fieldset>}
    <label className="block">Membership duration
      <select className="sy-field mt-1" value={hours} disabled={busy} onChange={e => setHours(e.target.value)}>
        {!pending && device.expiresAt && <option value="keep">Keep current expiry · {new Date(device.expiresAt).toLocaleString()}</option>}
        <option value="">Until revoked</option>
        <option value="1">1 hour from now</option><option value="8">8 hours from now</option>
        <option value="24">1 day from now</option><option value="168">1 week from now</option>
        <option value="720">30 days from now</option>
      </select>
    </label>
    {hours && selected.length > 0 && <p className="sy-muted">New jobs stop one minute before expiry. Switchyard tries to move running apps.</p>}
    <button className={primary} disabled={blocked}>
      {pending ? "Approve device" : device.status === "draining" ? "Save and resume" : "Save changes"}
    </button>
  </form>;
}
