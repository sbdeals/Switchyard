import { ChevronRight, CircleCheck, Ellipsis, Plus, RefreshCw } from "lucide-react";
import type { Device, DeviceSnapshot, Role } from "@/lib/devices/types";
import { platformName, roles } from "./Pair";

export type MachineAction = "details" | "edit" | "drain" | "revoke";
type Open = (type: MachineAction, device: Device) => void;
type Projects = DeviceSnapshot["projects"];

const access: Record<Role, string> = { host: "Apps", pool: "Shared pool", delegate: "AI", failover: "Standby" };

function Computer({ platform }: { platform: string }) {
  return <svg aria-hidden="true" viewBox="0 0 72 60" className="w-12 shrink-0 drop-shadow-md md:w-[70px]">
    {platform === "linux" ? [16, 8, 0].map(y => <g key={y} transform={`translate(0 ${y})`}>
      <path d="M9 19 31 11 64 19 41 28Z" fill="#a5aabe" />
      <path d="M9 19 41 28v6L9 25Z" fill="#646a7d" />
      <path d="M41 28 64 19v6l-23 9z" fill="#4b5263" />
      <path d="m13 23 14 4" stroke="#343945" strokeWidth="2" />
      <circle cx="36" cy="29" r="1.2" fill="#d1d5dd" />
    </g>) : platform === "win32" ? <>
      <path d="m18 38-3-28 37 8 4 26z" fill="#686c7e" />
      <path d="m20 35-2-22 32 7 3 21z" fill="#242634" />
      <path d="m20 35-2-22 32 7-19 5z" fill="#39384e" />
      <path d="m18 36 37 7-11 7L6 42Z" fill="#a1a3b1" />
      <path d="m19 38 30 6-5 3-31-6z" fill="#555763" />
      <path d="M6 42v2l38 8 12-7v-2l-12 7Z" fill="#696e81" />
      <circle cx="32" cy="42" r="1.3" fill="#f2987b" />
    </> : <>
      <path d="M8 28v8l30 10 26-10v-8" fill="#696879" />
      <path d="M8 28 34 18 64 28 38 38Z" fill="#c0bed0" />
      <path d="M8 28 38 38v8L8 36Z" fill="#888896" />
      <path d="M34 43h1.5" stroke="#e0f4ee" strokeWidth="1.8" />
      <path d="M28 28 36 25l7 3-7 3Z" fill="#9c9eaf" />
    </>}
  </svg>;
}

function Status({ status }: { status: Device["status"] }) {
  const tone = status === "online" ? "text-ok" : status === "offline" ? "text-fg-muted" : "text-warn";
  return <span className={`inline-flex items-center gap-2.5 text-xs capitalize md:text-sm ${tone}`}>
    <span className="size-[7px] rounded-full bg-current ring-4 ring-current/10" aria-hidden />{status}
  </span>;
}

function MachineRow({ device, projects, open, preview }: {
  device: Device; projects: Projects; open: Open; preview: (id: string) => void;
}) {
  const { name, status, machine } = device;
  const granted = projects.filter(p => device.projectIds.includes(p.projectId));
  const pending = status === "pending";
  const offline = status === "offline";
  const canPreview = status === "online" && granted.length > 0 && device.roles.includes("host") && machine.docker;
  const label = pending ? "Review" : offline ? "Last seen" : canPreview ? "Preview" : "Manage";
  const project = granted.length === 1 ? granted[0].name : granted.length + " projects";
  const primary = offline && device.roles.includes("failover") ? "failover"
    : canPreview ? "host" : device.roles[0];
  return <li className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5 border-b border-border py-4 wrap-anywhere md:min-h-28 md:grid-cols-[minmax(0,1.5fr)_1fr_1fr_9rem] md:gap-4 md:px-1">
    <div className="flex items-center gap-3 md:gap-5">
      <span className="hidden min-[23.75rem]:block"><Computer platform={machine.platform} /></span>
      <div className="min-w-0">
        <h3 className="text-[15px] font-semibold tracking-tight md:text-[17px]"><bdi>{name}</bdi></h3>
        <p className="mt-0.5 text-xs text-fg-muted md:text-[13px]"><bdi>{platformName(machine.platform)}</bdi></p>
      </div>
    </div>
    <div className="col-start-1 row-start-2 ml-1 flex min-[23.75rem]:ml-16 md:col-auto md:row-auto md:ml-1">
      <Status status={status} />
    </div>
    <div className="hidden text-sm md:block">
      {pending ? "No access" : granted.length && primary
        ? <>{project} · {access[primary]}{device.roles.length > 1 && <span className="text-fg-muted"> +{device.roles.length - 1}</span>}</>
        : "Health only"}
    </div>
    <div className="col-start-2 row-span-2 row-start-1 flex items-center justify-end md:col-auto md:row-auto md:gap-1">
      <button className={`sy-button min-h-11 px-2.5 text-[13px] sm:px-3 sm:text-sm ${offline
        ? "border-transparent bg-transparent text-brand" : pending
          ? "border-border-strong bg-surface-hover enabled:hover:border-border-control"
          : "border-border-strong bg-transparent enabled:hover:border-border-control"}`}
        onClick={() => canPreview ? preview(device.id) : open(offline ? "details" : "edit", device)}>
        {label}<span className="sr-only"> for {name}</span>
      </button>
      <button className="grid size-11 place-items-center rounded-lg text-fg-muted hover:bg-surface hover:text-fg"
        aria-label={"Details for " + name} onClick={() => open("details", device)}>
        <Ellipsis size={18} aria-hidden />
      </button>
    </div>
  </li>;
}

function checkedWhen(checked: number, readAt: number) {
  const minutes = Math.floor((readAt - checked) / 60_000);
  if (minutes < 0 || minutes >= 1440) return new Date(checked).toLocaleDateString();
  if (minutes === 0) return "just now";
  if (minutes < 60) return minutes + " min ago";
  return Math.floor(minutes / 60) + " hr ago";
}

export function MachineList({ data, readAt, open, pair, preview, history }: {
  data: DeviceSnapshot; readAt: number; open: Open; pair: () => void; preview: (id: string) => void; history: () => void;
}) {
  const { inventory, projects } = data;
  const devices = data.devices.filter(d => d.status !== "expired" && d.status !== "revoked");
  const checked = inventory?.checkedAt;
  const stamp = checked ? new Date(checked).toLocaleString() : undefined;
  const pairButton = <button className="sy-primary min-h-11 bg-brand font-semibold text-bg enabled:hover:bg-brand/90" onClick={pair}>
    <Plus size={16} aria-hidden />Pair computer
  </button>;
  return <>
    {devices.length ? <>
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold tracking-tight sm:text-lg">{devices.length} {devices.length === 1 ? "computer" : "computers"}</h2>
        {pairButton}
      </div>
      <ul className="sy-stagger">
        {devices.map(device => <MachineRow key={device.id} device={device} projects={projects} open={open} preview={preview} />)}
      </ul>
    </> : <div className="flex flex-col items-center gap-4 border-b border-border py-12 text-center">
      <div className="flex items-center gap-2" aria-hidden>
        <Computer platform="win32" /><Computer platform="darwin" /><Computer platform="linux" />
      </div>
      <h2 className="text-xl font-semibold tracking-tight">No computers paired</h2>
      <p className="sy-muted max-w-sm">Connect a Mac, Windows PC or Linux server to monitor its health, preview apps or share a local model.</p>
      {pairButton}
    </div>}
    <div className="mt-4 flex items-center justify-between gap-3 text-[13px]">
      {inventory && (inventory.automatic
        ? <span className="flex items-center gap-1.5" title={stamp ? "Last checked " + stamp : undefined}>
          <CircleCheck size={15} className="shrink-0" aria-hidden />
          {checked ? "Access checked " + checkedWhen(checked, readAt) : "Automatic access checks on"}
        </span>
        : <span className="flex items-center gap-2 text-warn">
          <RefreshCw size={15} className="shrink-0" aria-hidden />
          <span>Automatic checks are off. Sign in and open Devices daily to keep project access active.
            {stamp && " Last checked " + stamp + "."}</span>
        </span>)}
      {data.audit.length > 0 && <button className="ml-auto inline-flex min-h-11 shrink-0 items-center gap-1 rounded-lg px-2 font-medium text-brand hover:bg-brand-soft"
        onClick={history}>History <ChevronRight size={14} aria-hidden /></button>}
    </div>
  </>;
}

function Gauge({ label, total, free }: { label: string; total: number; free: number }) {
  const gib = (n: number) => (n / 2 ** 30).toLocaleString(undefined, { maximumFractionDigits: 1 });
  return <div className="text-xs text-fg-muted">
    <div className="mb-2 flex justify-between gap-2"><span>{label}</span>
      <span className="tabular-nums">{total ? gib(total - free) + " / " + gib(total) + " GiB" : "Unavailable"}</span>
    </div>
    <div className="h-1.5 overflow-hidden rounded-full bg-surface-hover">
      <div className="h-full rounded-full bg-brand transition-[width] motion-reduce:transition-none"
        style={{ width: total ? (100 - 100 * free / total) + "%" : 0 }} />
    </div>
  </div>;
}

export function MachineDetails({ device, projects, open }: {
  device: Device; projects: Projects; open: Open;
}) {
  const { machine, status, expiresAt } = device;
  const pending = status === "pending";
  const labels = roles.filter(role => device.roles.includes(role.id)).map(role => role.label);
  const granted = projects.filter(p => device.projectIds.includes(p.projectId)).map(p => p.name);
  const rows = [
    ["Last seen", new Date(device.lastSeenAt).toLocaleString()],
    ["Access", pending ? "No access" : granted.length && labels.length ? labels.join(", ") : "Health only"],
    ...(!pending && labels.length && granted.length ? [["Projects", granted.join(", ")]] : []),
    [pending ? "Review by" : "Expires", expiresAt ? new Date(expiresAt).toLocaleString() : "Never"],
    ["Address", machine.ip],
    ["Fingerprint", device.fingerprint],
    ["Graphics", machine.gpu || "No GPU reported"],
    ["App hosting", machine.docker ? machine.portable ? "Portable apps" : "Direct previews" : "Off"],
    ["Local models", machine.models.join(", ") || "None reported"],
    ["Job slots", machine.slots],
  ] as const;
  return <div className="space-y-4 text-sm wrap-anywhere">
    <div className="flex items-center gap-3">
      <Computer platform={machine.platform} />
      <div>
        <Status status={status} />
        <p className="mt-1 text-fg-muted"><bdi>{platformName(machine.platform)}</bdi> · <bdi>{machine.arch}</bdi> · {machine.cpus} CPUs</p>
      </div>
    </div>
    <dl className="divide-y divide-border">
      {rows.map(([field, value]) => <div key={field} className="grid grid-cols-[1fr_2fr] gap-2 py-1.5">
        <dt className="text-fg-muted">{field}</dt><dd className="text-right">{value}</dd>
      </div>)}
    </dl>
    <Gauge label="Memory" total={machine.ramBytes} free={machine.freeRamBytes} />
    <Gauge label="Storage" total={machine.diskBytes} free={machine.freeDiskBytes} />
    <div className="flex flex-wrap gap-2 border-t border-border pt-4">
      <button className="sy-button" onClick={() => open("edit", device)}>
        {pending ? "Review" : status === "draining" ? "Manage and resume" : "Manage access"}
      </button>
      {status === "online" && <button className="sy-button" onClick={() => open("drain", device)}>Drain</button>}
      {!pending && <button className="ml-auto min-h-11 rounded-lg px-2 text-danger hover:bg-danger-soft"
        onClick={() => open("revoke", device)}>Revoke</button>}
    </div>
  </div>;
}
