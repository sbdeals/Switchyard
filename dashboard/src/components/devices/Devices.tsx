"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { ArrowUpRight, Cpu, Laptop, Network, Plus, RefreshCw, Server, Sparkles, Users } from "lucide-react";
import type { Device, DeviceAction, DeviceSnapshot } from "@/lib/devices/types";
import { Connections } from "@/components/ai/Connections";
import { AuditTrail, Dialog, errorMessage, request } from "./shared";
import { Membership, Pair, roles } from "./Pair";
import { Work } from "./Work";
import { Team } from "./Team";

const tabs = [
  ["machines", "Computers", Laptop], ["ai", "AI connections", Sparkles],
  ["work", "Work", Cpu], ["members", "Team", Users],
] as const;
function watch(callback: () => void) {
  window.addEventListener("hashchange", callback);
  return () => window.removeEventListener("hashchange", callback);
}

export function Devices() {
  const hash = useSyncExternalStore(watch, () => location.hash, () => "");
  const active = tabs.find(([id]) => hash === "#" + id)?.[0] ?? "machines";
  return <>
    <nav aria-label="Devices and AI" className="mb-6 flex flex-wrap gap-1 rounded-xl border border-border bg-surface p-1 sm:w-fit">
      {tabs.map(([id, label, Icon]) => <a key={id} href={"#" + id} aria-current={active === id ? "page" : undefined}
        className="inline-flex min-h-10 flex-auto items-center justify-center gap-2 rounded-lg px-3 text-sm font-medium text-fg-muted transition-colors hover:text-fg aria-current:bg-bg-elevated aria-current:text-brand aria-current:shadow-sm">
        <Icon size={16} aria-hidden />{label}
      </a>)}
    </nav>
    <div key={active} className="sy-enter">
      {active === "ai" ? <Connections /> : <Inventory tab={active} />}
    </div>
  </>;
}

type Panel = { type: "pair"; code: string; expiresAt: number } | { type: "edit" | "drain" | "revoke"; device: Device };

function Inventory({ tab }: { tab: "work" | "machines" | "members" }) {
  const [data, setData] = useState<DeviceSnapshot>();
  const [error, setError] = useState("");
  const [offline, setOffline] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [panel, setPanel] = useState<Panel>();
  function close() {
    if (!busy) { setPanel(undefined); setError(""); }
  }
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const next = await request<DeviceSnapshot>("/api/devices", undefined,
          AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]));
        if (controller.signal.aborted) return;
        setOffline("");
        setData(next);
      } catch (cause) {
        if (controller.signal.aborted) return;
        setData(undefined);
        setPanel(undefined);
        setOffline(errorMessage(cause));
      }
      timer = setTimeout(load, tab === "members" ? 15000 : 3500);
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [tab, refresh]);

  async function submit(input: DeviceAction) {
    if (busy) return false;
    setBusy(true);
    setError("");
    try {
      const result = await request<{ code: string; expiresAt: number }>("/api/devices", input);
      setPanel(input.action === "invite" ? { type: "pair", ...result } : undefined);
      setRefresh(n => n + 1);
      return true;
    } catch (cause) {
      setError(errorMessage(cause));
      return false;
    } finally { setBusy(false); }
  }

  if (offline) return <p className="sy-card" role="alert">{offline} <button className="sy-button" onClick={() => setRefresh(n => n + 1)}>Retry</button></p>;
  if (!data) return <p className="sy-muted" role="status">Checking devices…</p>;
  if (tab === "members") return <Team projects={data.projects} />;
  const alert = error && <p className="my-3 text-sm text-danger" role="alert">{error}</p>;
  if (tab === "work") return <>{alert}<Work data={data} busy={busy} submit={submit} /></>;
  const devices = data.devices.filter(d => !["expired", "revoked"].includes(d.status));
  const online = devices.filter(d => d.status === "online");
  const pending = devices.filter(d => d.status === "pending");
  const identify = (id: string) => data.devices.find(d => d.id === id)?.name ?? data.jobs.find(j => j.id === id)?.label ?? id;
  const pairButton = <button className="sy-primary" disabled={busy} onClick={() => submit({ action: "invite" })}>
    <Plus size={17} aria-hidden />Pair a computer
  </button>;
  return <>
    {!panel && alert}
    {!devices.length ? <div className="sy-card flex flex-col items-center gap-4 py-14 text-center">
      <div className="flex items-center text-brand" aria-hidden>
        <Laptop size={40} strokeWidth={1.5} /><span className="mx-2 w-10 border-t border-dashed border-brand" />
        <Network size={34} /><span className="mx-2 w-10 border-t border-dashed border-brand" /><Server size={36} strokeWidth={1.5} />
      </div>
      <h2 className="text-xl font-semibold">Connect your first computer</h2>
      <p className="sy-muted max-w-md">Run apps or share a local AI model from a laptop, desktop or server. Choose which projects it can help and for how long.</p>
      {pairButton}
      <p className="text-xs text-fg-subtle">Linux · Windows · macOS</p>
    </div> : <>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <h2 className="mr-auto text-lg font-semibold">{online.length} online
          {pending.length > 0 && <span className="ml-2 text-sm text-warn">· {pending.length} awaiting approval</span>}
        </h2>
        {!!online.length && <a className="sy-button" href="#work">Send work <ArrowUpRight size={16} /></a>}
        {pairButton}
      </div>
      <div className="sy-stagger grid items-start gap-4 md:grid-cols-2 xl:grid-cols-3">
        {devices.map(device => <MachineCard key={device.id} device={device} data={data} open={action => {
          setError(""); setPanel({ type: action, device });
        }} />)}
      </div>
    </>}
    {data.inventory && <p className={"mt-4 flex items-center gap-2 text-xs " +
      (data.inventory.automatic ? "text-fg-muted" : "text-warn")}>
      <RefreshCw size={14} className="shrink-0" aria-hidden />
      <span>{data.inventory.automatic
        ? "Switchyard checks project access automatically"
        : "Automatic checks are off. Sign in and open Devices daily to keep project access active"}
        {data.inventory.checkedAt && " · Last checked " + new Date(data.inventory.checkedAt).toLocaleString()}</span>
    </p>}
    {data.audit.length > 0 && <AuditTrail rows={data.audit} identify={identify} />}
    {panel && <Dialog close={close} title={panel.type === "pair" ? "Pair a computer" : panel.type === "edit"
      ? panel.device.status === "pending" ? "Review this computer" : "Manage device"
      : (panel.type === "drain" ? "Drain " : "Revoke ") + panel.device.name + "?"}>
      {panel.type === "pair" ? <Pair {...panel} ready={!!pending.length} close={close} /> :
        panel.type === "edit" ? <Membership device={panel.device} projects={data.projects} busy={busy} submit={submit} /> :
          <>
            <p className="sy-muted mb-5">{panel.type === "drain"
              ? "Stop taking new jobs and allow up to a minute to move apps. Portable apps keep their links and saved data. Without a replacement, apps may be unavailable. You can resume later."
              : "Block this device immediately. Running work may be interrupted. It will need a new code to join again."}</p>
            <button className="sy-primary" disabled={busy}
              onClick={() => submit({ action: panel.type === "drain" ? "drain" : "revoke", deviceId: panel.device.id })}>
              {panel.type === "drain" ? "Drain device" : "Revoke device"}
            </button>
          </>}
      {alert}
    </Dialog>}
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

function MachineCard({ device: d, data, open }: {
  device: Device; data: DeviceSnapshot; open: (action: "edit" | "drain" | "revoke") => void;
}) {
  const m = d.machine;
  const pending = d.status === "pending";
  const labels = roles.filter(r => d.roles.includes(r.id)).map(r => r.label);
  const projects = data.projects.filter(p => d.projectIds.includes(p.projectId));
  return <article className="sy-card space-y-4">
    <div className="flex items-center gap-3">
      <div className="rounded-xl bg-brand-soft p-3 text-brand"><Laptop size={23} aria-hidden /></div>
      <div className="min-w-0 flex-1"><h3 className="font-semibold">{d.name}</h3>
        <span className="text-xs text-fg-muted">{{ win32: "Windows", darwin: "macOS", linux: "Linux" }[m.platform] ?? m.platform} · {m.arch} · {m.cpus} CPUs</span>
      </div>
      <span className={"flex items-center gap-1.5 text-xs font-medium capitalize " +
        (d.status === "online" ? "text-ok" : d.status === "offline" ? "text-fg-muted" : "text-warn")}>
        <span className="size-2 rounded-full bg-current" />{d.status}
      </span>
    </div>
    <Gauge label="Memory" total={m.ramBytes} free={m.freeRamBytes} />
    <Gauge label="Storage" total={m.diskBytes} free={m.freeDiskBytes} />
    {pending ? <p className="font-mono text-sm text-brand">{d.fingerprint}</p> :
      <div className="space-y-1 text-sm">
        <p>{labels.length && projects.length ? labels.join(" · ") : "Health only"}</p>
        <p className="text-xs text-fg-muted">{projects.map(p => p.name).join(", ")}
          {d.expiresAt && " · Until " + new Date(d.expiresAt).toLocaleString()}</p>
      </div>}
    <details className="text-sm text-fg-muted">
      <summary>{m.docker ? m.portable ? "Portable apps · " : "Direct previews · " : ""}{m.models.length} AI models · {m.slots} {m.slots === 1 ? "slot" : "slots"}</summary>
      <p className="mt-2">{m.ip} · {m.gpu || "No GPU reported"}</p>
      <p>{m.models.join(", ")}</p>
      <p>Last seen {new Date(d.lastSeenAt).toLocaleString()}</p>
    </details>
    <div className="flex flex-wrap gap-2 border-t border-border pt-4">
      <button className={pending ? "sy-primary" : "sy-button"} onClick={() => open("edit")}>{pending ? "Review" : "Manage"}</button>
      {d.status === "online" && <button className="sy-button" onClick={() => open("drain")}>Drain</button>}
      <button className="ml-auto min-h-10 px-2 text-sm text-danger" onClick={() => open("revoke")}>{pending ? "Reject" : "Revoke"}</button>
    </div>
  </article>;
}
