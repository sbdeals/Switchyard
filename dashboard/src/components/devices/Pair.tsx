"use client";

import { useState } from "react";
import { Boxes, CircuitBoard, Layers, ShieldCheck } from "lucide-react";
import type { Device, DeviceAction, DeviceSnapshot, Role } from "@/lib/devices/types";
import { CopyValue } from "./shared";

const modelChoices = {
  "Health only": "",
  Ollama: " --ollama http://127.0.0.1:11434",
  "LM Studio": " --openai http://127.0.0.1:1234/v1",
  "llama.cpp": " --openai http://127.0.0.1:8080/v1",
  vLLM: " --openai http://127.0.0.1:8000/v1",
};

export function Pair({ code, expiresAt, ready, close }: { code: string; expiresAt: number; ready: boolean; close: () => void }) {
  const [apps, setApps] = useState(false);
  const [model, setModel] = useState("");
  const origin = window.location.origin;
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  if (!local && location.protocol !== "https:") return <p className="sy-muted">
    Open Switchyard over HTTPS or use a loopback tunnel before pairing a remote computer.
  </p>;
  const command = "switchyard join " + origin + (apps ? " --allow-apps" : "") + model;
  return <div className="space-y-4 text-sm">
    <p className="sy-muted">On the other computer, use a matching Switchyard CLI. You can share its resources without giving it access to change Switchyard.</p>
    <div>
      <label className="sy-label">Local AI to share
        <select className="sy-field mt-1" value={model} onChange={e => setModel(e.target.value)}>
          {Object.entries(modelChoices).map(([name, value]) => <option key={name} value={value}>{value ? name : "None"}</option>)}
        </select>
      </label>
      <label className="mt-3 flex items-center gap-2"><input type="checkbox" checked={apps} onChange={e => setApps(e.target.checked)} />
        Also accept app previews with Docker</label>
    </div>
    <div>
      <h3 className="font-semibold">1. Run this command in a terminal</h3>
      <CopyValue value={command} key={command} label="join command" />
      {local && <p className="sy-muted">This address works on this computer. For a different one, forward this port through SSH or use your dashboard’s HTTPS address.</p>}
    </div>
    <div>
      <h3 className="font-semibold">2. Enter the code when prompted</h3>
      <CopyValue value={code} label="pairing code" privateValue />
      <p className="sy-muted">Use once before {new Date(expiresAt).toLocaleTimeString()}. Check the fingerprint here before approving.</p>
    </div>
    <button className="sy-primary w-full" onClick={close}>{ready ? "Review pending devices" : "Back to devices"}</button>
  </div>;
}

export const roles = [
  { id: "host", label: "Host apps", detail: "Run approved Docker images.", Icon: Boxes },
  { id: "pool", label: "Share capacity", detail: "Take jobs from the project pool.", Icon: Layers },
  { id: "delegate", label: "Receive AI work", detail: "Accept requests sent directly here.", Icon: CircuitBoard },
  { id: "failover", label: "Provide failover", detail: "Take over if another device leaves.", Icon: ShieldCheck },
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
  const [checked, setChecked] = useState(false);
  const [hours, setHours] = useState(!pending && device.expiresAt ? "keep" : "");
  const scoped = ids.filter(id => projects.some(p => p.projectId === id));
  return <form className="space-y-4 text-sm" onSubmit={event => {
    event.preventDefault();
    submit({ action: pending ? "approve" : "configure", deviceId: device.id, roles: selected, projectIds: scoped,
      ...(hours === "keep" ? { keepExpiry: true } : hours ? { ttlHours: Number(hours) } : {}) });
  }}>
    <div className="rounded-lg border border-border-strong bg-surface p-3">
      <div className="font-semibold wrap-anywhere">{device.name}</div>
      <p className="sy-muted">{device.machine.platform} · {device.machine.ip} · {device.machine.cpus} CPUs</p>
      <p className="mt-1 font-mono text-base text-brand">{device.fingerprint}</p>
      {pending && <label className="mt-2 flex items-center gap-2">
        <input required type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)} />
        The fingerprint matches the one in my terminal
      </label>}
    </div>
    <fieldset>
      <legend className="sy-label">How should this device help?</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {roles.map(({ id, label, detail, Icon }) => <label key={id}
          className="cursor-pointer rounded-xl border border-border-strong p-3 has-checked:border-brand has-checked:bg-brand-soft">
          <span className="flex items-center gap-2 font-medium"><Icon size={16} aria-hidden className="text-brand" />{label}
            <input type="checkbox" className="ml-auto" checked={selected.includes(id)}
              onChange={() => setSelected(toggle(selected, id))} />
          </span>
          <span className="mt-1 block text-xs text-fg-muted">{detail}</span>
        </label>)}
      </div>
      {!selected.length && <p className="sy-muted mt-2">Leave all off to monitor health only.</p>}
      {selected.includes("host") && !device.machine.docker && <p className="mt-2 text-warn">Restart the worker with --allow-apps to enable Docker.</p>}
      {(selected.includes("pool") || selected.includes("delegate") || selected.includes("failover")) && !device.machine.models.length &&
        <p className="sy-muted mt-2">No models detected. To accept AI tasks, restart with --ollama or --openai and a local model URL.</p>}
    </fieldset>
    {selected.length > 0 && <fieldset>
      <legend className="sy-label">Projects that may send work</legend>
      <div className="flex max-h-28 flex-wrap gap-2 overflow-y-auto">
        {projects.map(p => <label key={p.projectId} className="sy-button cursor-pointer has-checked:border-brand">
          <input type="checkbox" checked={ids.includes(p.projectId)} onChange={() => setIds(toggle(ids, p.projectId))} />{p.name}
        </label>)}
      </div>
      <p className="sy-muted mt-2">{scoped.length ? "Trust this computer with these projects’ prompts, app images and saved data." : "Without a project, this device will only report health."}</p>
    </fieldset>}
    <label className="block">Membership
      <select className="sy-field mt-1" value={hours} onChange={e => setHours(e.target.value)}>
        {!pending && device.expiresAt && <option value="keep">Keep current expiry · {new Date(device.expiresAt).toLocaleString()}</option>}
        <option value="">Until revoked</option>
        <option value="1">1 hour from now</option><option value="8">8 hours from now</option>
        <option value="24">1 day from now</option><option value="168">1 week from now</option>
        <option value="720">30 days from now</option>
      </select>
    </label>
    {hours && <p className="sy-muted">New work stops one minute before expiry. Switchyard will look for a replacement for running apps.</p>}
    <button className="sy-primary w-full" disabled={busy || (pending && !checked)}>
      {pending ? "Approve device" : device.status === "draining" ? "Save and resume" : "Save changes"}
    </button>
  </form>;
}
