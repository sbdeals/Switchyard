"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ApiError } from "@/lib/api-client";
import type { Device, DeviceAction, DeviceInvitation, DeviceSnapshot } from "@/lib/devices/types";
import { Connections } from "@/components/ai/Connections";
import { AuditRows, Dialog, errorMessage, request } from "./shared";
import { MachineDetails, MachineList, type MachineAction } from "./MachineList";
import { Membership, Pair } from "./Pair";
import { Work } from "./Work";
import { Team } from "./Team";

const tabs = [
  ["machines", "Computers"], ["work", "Jobs"], ["members", "Access"], ["ai", "Models"],
] as const;

export function Devices() {
  const [previewId, setPreviewId] = useState<string>();
  const watch = useCallback((notify: () => void) => {
    function onChange() {
      if (location.hash !== "#work") setPreviewId(undefined);
      notify();
    }
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  const hash = useSyncExternalStore(watch, () => location.hash, () => "");
  const active = tabs.find(([id]) => hash === "#" + id)?.[0] ?? "machines";
  return <>
    <nav aria-label="Devices and AI" className="mb-5 flex flex-wrap gap-x-4 border-b border-border min-[23.75rem]:gap-x-5 sm:gap-x-7">
      {tabs.map(([id, label]) => <a key={id} href={"#" + id} aria-current={active === id ? "page" : undefined}
        className={`-mb-px inline-flex min-h-12 items-center border-b-2 text-[13px] font-medium transition-colors sm:text-sm ${active === id
          ? "border-brand text-fg" : "border-transparent text-fg-muted hover:text-fg"}`}>
        {label}
      </a>)}
    </nav>
    <div key={active} className="sy-enter">
      {active === "ai" ? <Connections /> : <Inventory tab={active} initialDeviceId={previewId} preview={id => {
        setPreviewId(id);
        location.hash = "work";
      }} />}
    </div>
  </>;
}

type Panel = ({ type: "pair" } & Partial<DeviceInvitation>) | { type: "history" }
  | { type: MachineAction; device: Device };

function Inventory({ tab, initialDeviceId, preview }: {
  tab: "work" | "machines" | "members"; initialDeviceId?: string; preview: (id: string) => void;
}) {
  const [data, setData] = useState<DeviceSnapshot>();
  const [readAt, setReadAt] = useState(0);
  const [error, setError] = useState("");
  const [offline, setOffline] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [panel, setPanel] = useState<Panel>();
  const poll = useRef<AbortController | null>(null);
  const write = useRef<AbortController | null>(null);

  function show(next?: Panel) {
    if (write.current) return;
    setError("");
    setPanel(next);
  }
  function open(type: MachineAction, device: Device) {
    show({ type, device });
  }
  const disconnect = useCallback((cause: unknown) => {
    // A delayed write must never reopen a code after a failed access check.
    write.current?.abort();
    write.current = null;
    setBusy(false);
    setData(undefined);
    setPanel(undefined);
    setError("");
    setOffline(errorMessage(cause));
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    poll.current = controller;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      if (controller.signal.aborted) return;
      try {
        const next = await request<DeviceSnapshot>("/api/devices", undefined,
          AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]));
        if (controller.signal.aborted) return;
        setOffline("");
        setData(next);
        setReadAt(Date.now());
        // Once consumed, retain only the ID for the matching review step.
        setPanel(current => current?.type === "pair" && current.code && next.devices.some(d => d.id === current.deviceId)
          ? { type: "pair", deviceId: current.deviceId } : current);
      } catch (cause) {
        if (controller.signal.aborted) return;
        disconnect(cause);
      }
      timer = setTimeout(load, tab === "members" ? 15000 : 3500);
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); write.current?.abort(); };
  }, [tab, refresh, disconnect]);

  async function submit(input: DeviceAction) {
    if (write.current) return false;
    const controller = new AbortController();
    write.current = controller;
    setBusy(true);
    setError("");
    if (input.action === "invite") setPanel({ type: "pair" });
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
      if (input.action === "invite") {
        const { code, expiresAt, deviceId } = await request<DeviceInvitation>("/api/devices", input, signal);
        if (controller.signal.aborted) return false;
        if (!deviceId || !code || !Number.isFinite(expiresAt)) {
          setError("This invitation is missing pairing details. Check your Switchyard version before trying again.");
          return false;
        }
        setPanel({ type: "pair", code, expiresAt, deviceId });
      } else {
        await request("/api/devices", input, signal);
        if (controller.signal.aborted) return false;
        setPanel(undefined);
      }
      setRefresh(n => n + 1);
      return true;
    } catch (cause) {
      if (controller.signal.aborted) return false;
      if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) {
        // An older successful poll cannot restore data after access was denied.
        poll.current?.abort();
        disconnect(cause);
      } else setError(errorMessage(cause));
      return false;
    } finally {
      if (write.current === controller) {
        write.current = null;
        setBusy(false);
      }
    }
  }

  if (offline) return <p className="sy-card flex flex-wrap items-center gap-3" role="alert">
    {offline} <button className="sy-button" onClick={() => setRefresh(n => n + 1)}>Retry</button>
  </p>;
  if (!data) return <p className="sy-muted" role="status">Checking devices…</p>;
  if (tab === "members") return <Team projects={data.projects} />;
  const alert = error && <p className="my-3 text-sm text-danger wrap-anywhere" role="alert">{error}</p>;
  if (tab === "work") return <>{alert}
    <Work key={initialDeviceId} initialDeviceId={initialDeviceId} data={data} busy={busy} submit={submit} error={error} />
  </>;

  const close = () => show();
  const identify = (id: string) => data.devices.find(d => d.id === id)?.name ?? data.jobs.find(j => j.id === id)?.label ?? id;
  return <>
    {!panel && alert}
    <MachineList data={data} readAt={readAt} open={open} pair={() => show({ type: "pair" })}
      preview={preview} history={() => show({ type: "history" })} />
    {panel?.type === "history" && <Dialog close={close} title="Activity history">
      <AuditRows rows={data.audit} identify={identify} />
    </Dialog>}
    {panel?.type === "pair" && <Dialog close={close} title="Pair a computer">
      <Pair code={panel.code} expiresAt={panel.expiresAt} deviceId={panel.deviceId}
        busy={busy} close={close} generate={() => submit({ action: "invite" })}
        pending={data.devices} review={device => open("edit", device)} />
      {alert}
    </Dialog>}
    {panel && "device" in panel && <MachineDialog key={panel.type} panel={panel} data={data}
      busy={busy} open={open} close={close} submit={submit} error={error} />}
  </>;
}

// Let telemetry update live, but discard a decision if its subject or access changed.
export function sameMembership(before: Device, current: Device) {
  return before.id === current.id && before.name === current.name && before.status === current.status &&
    before.fingerprint === current.fingerprint && before.machine.ip === current.machine.ip &&
    before.expiresAt === current.expiresAt && before.roles.join() === current.roles.join() &&
    before.projectIds.length === current.projectIds.length && before.projectIds.every((id, i) => current.projectIds[i] === id);
}

function MachineDialog({ panel, data, busy, open, close, submit, error }: {
  panel: Extract<Panel, { device: Device }>; data: DeviceSnapshot; busy: boolean; close: () => void;
  open: (type: MachineAction, device: Device) => void; submit: (input: DeviceAction) => void; error: string;
}) {
  const { type } = panel;
  const device = data.devices.find(d => d.id === panel.device.id);
  if (!device || device.status === "expired" || device.status === "revoked" ||
      (type !== "details" && !sameMembership(panel.device, device))) {
    return <Dialog title="Access changed" close={close}>
      <p className="sy-muted" role="alert">This computer’s membership changed or ended. Check the computer list before trying again.</p>
    </Dialog>;
  }
  const pending = device.status === "pending";
  const verb = type === "drain" ? "Drain" : pending ? "Reject" : "Revoke";
  const title = type === "details" ? device.name : type === "edit" ? pending ? "Review this computer" : "Manage access"
    : verb + " " + device.name + "?";
  return <Dialog title={title} close={close}>
    {type === "details" ? <MachineDetails device={device} projects={data.projects} open={open} />
      : type === "edit" ? <>
        <Membership device={device} projects={data.projects} busy={busy} submit={submit} />
        {pending && <button className="mt-2 min-h-11 w-full rounded-lg text-sm font-medium text-danger hover:bg-danger-soft"
          disabled={busy} onClick={() => open("revoke", device)}>Reject device</button>}
      </> : <>
        <p className="sy-muted mb-5">{type === "drain"
          ? "Stop new jobs and allow up to a minute to move apps. Portable apps keep their links and saved data. Apps may be unavailable without another host. You can resume later."
          : pending ? "This computer won’t be approved. It will need a new code to join again."
            : "Block this computer immediately. Running jobs may be interrupted. It will need a new code to join again."}</p>
        <div className="flex flex-wrap justify-end gap-2">
          <button className="sy-button" disabled={busy} onClick={close}>Cancel</button>
          <button className="sy-primary" disabled={busy} onClick={() => submit({ action: type, deviceId: device.id })}>
            {verb} device
          </button>
        </div>
      </>}
    {error && <p className="mt-3 text-sm text-danger wrap-anywhere" role="alert">{error}</p>}
  </Dialog>;
}
