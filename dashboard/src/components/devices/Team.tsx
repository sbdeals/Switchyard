"use client";

import { useEffect, useState } from "react";
import { UserPlus } from "lucide-react";
import type { DeviceSnapshot } from "@/lib/devices/types";
import type { TeamSnapshot } from "@/lib/team/access";
import { AuditTrail, CopyValue, Dialog, errorMessage, request } from "./shared";

type Panel = { type: "invite" } | { type: "issued"; token: string } | { type: "revoke"; id: string };

export function Team({ projects }: { projects: DeviceSnapshot["projects"] }) {
  const [data, setData] = useState<TeamSnapshot>();
  const [panel, setPanel] = useState<Panel>();
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [role, setRole] = useState<"viewer" | "operator">("viewer");
  const [now, setNow] = useState(0);
  const [projectId, setProjectId] = useState("");
  const project = (id: string) => projects.find(p => p.projectId === id);
  const identify = (id: string) => {
    const m = data?.members.find(m => m.id === id || "team:" + m.id === id);
    return m ? m.name + " (" + m.id.slice(0, 8) + ")" : project(id)?.name ?? id;
  };

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const result = await request<TeamSnapshot>("/api/team", undefined,
          AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]));
        if (controller.signal.aborted) return;
        setData(result);
        setNow(Date.now());
      } catch (cause) {
        if (controller.signal.aborted) return;
        setData(undefined);
        setPanel(undefined);
        setError(errorMessage(cause));
      }
      timer = setTimeout(load, 10000);
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [refresh]);

  async function perform(input: { action: "invite"; name: string; ttlHours: number } | { action: "revoke"; id: string }) {
    if (busy) return;
    setBusy(true); setError("");
    try {
      const result = await request<{ token: string }>("/api/team",
        input.action === "invite" ? { ...input, projectId, role } : input);
      setPanel(input.action === "invite" ? { type: "issued", token: result.token } : undefined);
      setRefresh(n => n + 1);
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }
  const alert = error && <p role="alert" className="mt-3 text-sm text-danger">{error}</p>;
  return <>
    <section className="sy-card">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-semibold">Project access</h2>
        <button className="sy-primary" disabled={!data || !projects.length} onClick={() => {
          setRole("viewer"); setProjectId(""); setError(""); setPanel({ type: "invite" });
        }}><UserPlus size={16} />Invite a teammate</button>
      </div>
      <p className="sy-muted mt-2">Invite a person or agent to work in one project through the CLI or MCP. Pairing a computer gives it no team permissions.</p>
      {!projects.length && <p className="sy-muted mt-3">Create a project in the workspace first.</p>}
      {!panel && alert}
      <ul className="mt-4 divide-y divide-border">
        {data?.members.map(m => {
          const status = m.revokedAt ? "Revoked" : m.expiresAt <= now ? "Expired" : "";
          return <li key={m.id} className="flex flex-wrap items-center gap-3 border-t border-border py-3 text-sm">
            <div className="min-w-0 flex-1"><p className="font-medium">{m.name} · {m.role}</p>
              <p className="text-fg-muted">{project(m.projectId)?.name ?? m.projectId} · {m.id.slice(0, 8)} · {status || "Until " + new Date(m.expiresAt).toLocaleString()}</p>
            </div>
            {!status && <button className="sy-button text-danger" onClick={() => {
              setError(""); setPanel({ type: "revoke", id: m.id });
            }}>Revoke</button>}
          </li>;
        })}
      </ul>
    </section>
    {data && <AuditTrail rows={data.audit} identify={identify} />}
    {panel && <Dialog close={() => { if (!busy) { setPanel(undefined); setError(""); } }}
      title={panel.type === "invite" ? "Invite a teammate" : panel.type === "issued" ? "Save the project token" : "Revoke access?"}>
      {panel.type === "invite" && <form className="space-y-4" onSubmit={event => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        void perform({ action: "invite", name: String(fields.get("name")), ttlHours: Number(fields.get("hours")) });
      }}>
        <label className="block text-sm">Person or agent
          <input className="sy-field mt-1" name="name" placeholder="Release assistant" required maxLength={80} autoComplete="off" />
        </label>
        <label className="block text-sm">Project
          <select className="sy-field mt-1" value={projectId} onChange={e => setProjectId(e.target.value)} required>
            <option value="">Choose a project</option>
            {projects.map(p => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
          </select>
        </label>
        <label className="block text-sm">Role
          <select className="sy-field mt-1" value={role} onChange={e => setRole(e.target.value === "operator" ? "operator" : "viewer")}>
            <option value="viewer">Viewer · See project jobs</option>
            <option value="operator">Operator · Manage pooled work</option>
          </select>
        </label>
        {role === "operator" && <p className="sy-muted">Operators can send prompts, start and cancel pooled jobs, move portable apps and send requests that read or change their data. Stopping an app deletes its saved data.</p>}
        <label className="block text-sm">Expires in
          <select className="sy-field mt-1" name="hours" defaultValue="24">
            <option value="1">1 hour</option><option value="24">1 day</option>
            <option value="168">1 week</option><option value="720">30 days</option>
          </select>
        </label>
        <button className="sy-primary" disabled={busy || !project(projectId)}>Create invitation</button>
      </form>}
      {panel.type === "issued" && <>
        <p className="sy-muted">Copy once and share privately. Anyone with this token can use the granted role until expiry or revocation.</p>
        <CopyValue label="project token" value={panel.token} privateValue />
        <p className="sy-muted mt-4">Store as <code>SWITCHYARD_TEAM_TOKEN</code> in the recipient’s secret manager. Connect their MCP client with</p>
        <CopyValue label="MCP command" value={"switchyard mcp team --url " + window.location.origin} />
      </>}
      {panel.type === "revoke" && <>
        <p className="sy-muted mb-4">{identify(panel.id)} will lose access immediately. Previously submitted work continues.</p>
        <button className="sy-primary" disabled={busy} onClick={() => perform({ action: "revoke", id: panel.id })}>Revoke access</button>
      </>}
      {alert}
    </Dialog>}
  </>;
}
