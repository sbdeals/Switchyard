import Link from "next/link";
import { useState } from "react";
import { LoaderCircle, Play, Send } from "lucide-react";
import type { Device, DeviceAction, DeviceSnapshot, Task } from "@/lib/devices/types";
import { Dialog } from "./shared";

export function computerLabel(device: Device, devices: Device[]) {
  return devices.some(d => d.id !== device.id && d.name === device.name)
    ? device.name + " · " + device.fingerprint : device.name;
}

export function workPlacement(devices: Device[], projectId: string, kind: Task["kind"], target: string,
  expectedPortable?: boolean) {
  const app = kind === "app";
  const approved = devices.filter(d => ["online", "offline", "draining"].includes(d.status) &&
    d.projectIds.includes(projectId) && (app ? d.roles.includes("host") && d.machine.docker : d.machine.models.length > 0));
  // Determine the pool's mode from grants before checking health. A portable
  // host going offline must never make a direct preview the implicit choice.
  const shared = approved.filter(d => d.roles.includes("pool"));
  const portablePool = app && shared.some(d => d.machine.portable);
  const pool = shared.filter(d => d.status === "online" && (!portablePool || d.machine.portable));
  const direct = approved.filter(d => d.status === "online" && (app || d.roles.includes("delegate")));
  const eligible = target ? direct.filter(d => d.id === target) : pool;
  const portable = target ? app && approved.some(d => d.id === target && d.machine.portable) : portablePool;
  // A poll can change storage mode even when the computer ID stays the same.
  const changed = app && eligible.length > 0 && expectedPortable !== undefined && portable !== expectedPortable;
  return { pool, direct, available: changed ? [] : eligible, portable, changed };
}

export function initialPlacement(data: DeviceSnapshot, kind: Task["kind"], target = "", filter = "") {
  const projects = target
    ? data.projects.filter(p => workPlacement(data.devices, p.projectId, kind, target).available.length)
    : data.projects;
  const projectId = !target && filter && projects.some(p => p.projectId === filter)
    ? filter : projects.length === 1 ? projects[0].projectId : "";
  const { portable } = workPlacement(data.devices, projectId, kind, target);
  return { projectId, target, portable };
}

function unavailable(device: Device | undefined, projectId: string, app: boolean) {
  if (!device || device.status === "revoked") return "This computer is no longer available.";
  if (device.status === "pending") return device.name + " needs approval.";
  if (device.status === "expired") return "Access has expired for " + device.name + ".";
  if (device.status === "offline") return device.name + " is offline.";
  if (device.status === "draining") return device.name + " is finishing existing jobs.";
  if (app && !device.machine.docker) return device.name + " needs Docker to run previews.";
  if (app && !device.roles.includes("host")) return device.name + " needs permission to host apps.";
  if (!app && !device.roles.includes("delegate")) return device.name + " needs permission to receive AI requests.";
  if (!app && !device.machine.models.length) return device.name + " has no models loaded.";
  return projectId ? device.name + " lacks permission for this job in this project."
    : device.name + " needs access to a project before it can run this job.";
}

export type WorkProps = {
  data: DeviceSnapshot;
  busy: boolean;
  error?: string;
  submit: (input: DeviceAction) => Promise<boolean>;
};

export function StartJob({ data, busy, error, submit, kind, initialDeviceId, filter, close, sent }: WorkProps & {
  kind: Task["kind"]; initialDeviceId?: string; filter: string; close: () => void; sent: (projectId: string) => void;
}) {
  const [choice, setChoice] = useState(() => initialPlacement(data, kind, initialDeviceId, filter));
  const [model, setModel] = useState("");
  const [prompt, setPrompt] = useState("");
  const [image, setImage] = useState("");
  const [port, setPort] = useState("80");
  const [failed, setFailed] = useState(false);
  const { projectId, target } = choice;
  const app = kind === "app";
  const project = data.projects.find(p => p.projectId === projectId);
  const device = data.devices.find(d => d.id === target);
  const { pool, direct, available, portable, changed } = workPlacement(data.devices, projectId, kind, target, choice.portable);
  const models = [...new Set(available.flatMap(d => d.machine.models))];
  const suggestion = direct.find(d => !app || d.machine.portable) ?? direct[0];
  const portNumber = Number(port);
  const portValid = Number.isInteger(portNumber) && portNumber >= 1 && portNumber <= 65535;
  const valid = !!project && available.length > 0 &&
    (app ? !!image.trim() && portValid : !!prompt.trim() && models.includes(model));
  function choose(projectId: string, target: string) {
    const { portable } = workPlacement(data.devices, projectId, kind, target);
    setChoice({ projectId, target, portable });
    setModel("");
    setPrompt("");
    setFailed(false);
  }
  function placementHint() {
    if (!data.projects.length) return "You need a project to start a job.";
    if (!project) {
      if (projectId) return "This project is no longer available. Choose another project.";
      if (target && !data.projects.some(p => workPlacement(data.devices, p.projectId, kind, target).available.length)) {
        return unavailable(device, "", app);
      }
      return "Choose a project to continue.";
    }
    if (changed) return "Storage has changed. Select a destination again to review the new preview type.";
    if (available.length) return "";
    if (target) return unavailable(device, projectId, app);
    if (portable) return "No portable host in the pool is online.";
    if (!direct.length) return app ? "No online computer has Docker and permission to host apps for this project."
      : "No online computer can share a model for this project.";
    return app ? "No computer in the pool can host this preview right now." : "No model is available in the pool.";
  }
  const reason = placementHint();
  const title = !app ? "AI request" : device ? "Preview on " + computerLabel(device, data.devices) : "App preview";
  return <Dialog title={title} close={() => { if (!busy) close(); }}>
    <form className="space-y-4 text-sm wrap-anywhere" onSubmit={async event => {
      event.preventDefault();
      if (!valid || busy) return;
      const task: Task = app ? { kind, image: image.trim(), port: portNumber } : { kind, model, prompt };
      setFailed(false);
      if (await submit({ action: "run", projectId, deviceId: target || undefined, task, ...(portable && { portable: true }) })) {
        sent(projectId);
      } else setFailed(true);
    }}>
      <fieldset disabled={busy} className="min-w-0 space-y-4">
        {!!data.projects.length && <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          <label className="min-w-0 font-medium">Project
            <select className="sy-field mt-1.5 min-h-11 font-normal" value={projectId} required
              onChange={event => choose(event.target.value, target)}>
              <option value="">Choose a project</option>
              {projectId && !project && <option disabled value={projectId}>Project unavailable</option>}
              {data.projects.map(p => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
            </select>
          </label>
          <label className="min-w-0 font-medium">Run on
            <select className="sy-field mt-1.5 min-h-11 font-normal" value={changed ? "changed" : target} disabled={!project}
              onChange={event => choose(projectId, event.target.value)}>
              {changed && <option value="changed" disabled>Choose again</option>}
              <option value="">Shared pool{project && " · " + pool.length + " online"}</option>
              {direct.map(d => <option key={d.id} value={d.id}>
                {computerLabel(d, data.devices)}{app && (d.machine.portable ? " · Portable" : " · Direct")}
              </option>)}
              {target && !available.length && !changed && <option value={target} disabled>
                {device?.name ?? "Computer unavailable"}
              </option>}
            </select>
          </label>
        </div>}
        {reason && <div className="flex flex-wrap items-center gap-2 rounded-lg bg-surface px-3 py-2">
          <p role="status" className="min-w-32 flex-1 text-fg-muted">{reason}
            {app && !target && !changed && suggestion && !suggestion.machine.portable &&
              " The suggested computer only runs direct previews without saved data."}</p>
          {!data.projects.length ? <Link className="sy-button min-h-11" href="/?tool=projects">Manage projects</Link>
            : project && !target && !changed && suggestion
              ? <button className="sy-button min-h-11 max-w-full" type="button" onClick={() => choose(projectId, suggestion.id)}>
                Use {computerLabel(suggestion, data.devices)}
              </button>
            : !changed && (project || target) && !pool.length && !direct.length &&
              <a className="sy-button min-h-11" href="#machines" onClick={close}>Manage computers</a>}
        </div>}
        {app ? <>
          <div>
            <div className="grid grid-cols-[minmax(0,1fr)_5rem] items-end gap-3">
              <label className="min-w-0 font-medium">Docker Hub image
                <input className="sy-field mt-1.5 min-h-11 font-normal" value={image} maxLength={255}
                  onChange={e => setImage(e.target.value)} placeholder="nginx:alpine" spellCheck={false} required />
              </label>
              <label className="min-w-0 font-medium">Port
                <input type="number" aria-label="Container HTTP port" className="sy-field mt-1.5 min-h-11 px-2 font-normal"
                  min={1} max={65535} value={port} onChange={e => setPort(e.target.value)} required />
              </label>
            </div>
            <p className="text-fg-muted">Try the example <button type="button"
              className="min-h-11 text-brand underline underline-offset-4"
              onClick={() => { setImage("nginx:alpine"); setPort("80"); }}>nginx:alpine</button>.</p>
            {!portValid && <p role="status" className="text-warn">Enter a whole port number from 1 to 65535.</p>}
          </div>
          {!!project && !!available.length && <div className="space-y-1" role="status">
            {portable ? <>
              <p className="font-medium">Portable · Signed-in admins can open the link</p>
              <p className="sy-muted">The link and the last save in <code>/data</code> move with your app.
                Changes since that save can be lost. Stopping deletes the saved data.</p>
              {!target && <p className="sy-muted">Project operators can send requests, move the app and stop it.</p>}
            </> : <>
              <p className="font-medium text-warn">Direct preview only</p>
              <p className="sy-muted">Files won’t move. A new host means a new link.
                Anyone who can reach the address can open it without signing in.</p>
            </>}
            <p className="sy-muted">No outbound network.{target && " An approved standby can take over."}</p>
            <details className="text-fg-muted">
              <summary className="py-3 text-fg">Image requirements and limits</summary>
              Use the same approved image on each host. It must serve HTTP as an unprivileged user with a read-only root.
              {portable && <> Files and SQLite databases in <code>/data</code> can use up to 32 MiB,
                4,096 entries and 16 MiB compressed.</>}
            </details>
          </div>}
        </> : <>
          <label className="block font-medium">Local model
            <select className="sy-field mt-1.5 min-h-11 font-normal" value={model} disabled={!models.length} required
              onChange={e => { setModel(e.target.value); setPrompt(""); }}>
              <option value="">Choose a model</option>
              {model && !models.includes(model) && <option disabled value={model}>Model unavailable</option>}
              {models.map(id => <option key={id}>{id}</option>)}
            </select>
          </label>
          <label className="block font-medium">Prompt
            <textarea className="sy-field mt-1.5 font-normal" rows={4} value={prompt} maxLength={16000}
              disabled={!models.includes(model)} onChange={e => setPrompt(e.target.value)} required />
          </label>
          <p className="sy-muted">{target ? "The selected computer or an approved standby" : "An approved computer in this pool"} can
            read your prompt. Leave out secrets. Only you can see the reply in Jobs.</p>
        </>}
      </fieldset>
      {failed && <p role="alert" className="text-danger">{error || "Check recent jobs before trying again."}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className="sy-button min-h-11" onClick={close} disabled={busy}>Cancel</button>
        <button className="sy-primary min-h-11 bg-brand font-semibold text-bg enabled:hover:bg-brand/90" disabled={busy || !valid}>
          {busy ? <><LoaderCircle size={16} aria-hidden className="motion-safe:animate-spin" />Sending…</>
            : app ? <><Play size={16} aria-hidden />Start preview</> : <><Send size={16} aria-hidden />Send request</>}
        </button>
      </div>
    </form>
  </Dialog>;
}
