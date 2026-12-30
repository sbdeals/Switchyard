"use client";

import { useState } from "react";
import { api, problemText } from "@/agent/components/shell/api";
import { button, field, Problem, Switch } from "@/agent/components/shell/panel-ui";
import { useLoad } from "@/agent/components/shell/use-load";
import type { Peer, PeerResponse } from "@/agent/lib/peers/types";
import { Row } from "./Section";

const PATH = "/api/agent/peers";
const gb = (bytes: number) => (bytes / 1024 ** 3).toLocaleString("en-US", { maximumFractionDigits: 1 }) + " GB";

export function capacity(peers: Peer[]): string {
  const online = peers.filter(p => p.online && !p.paused);
  if (!online.length) return peers.length ? "No computers online" : "Share computing power without giving desktop access.";
  const sum = (read: (p: Peer) => number) => online.reduce((n, p) => n + read(p), 0);
  return `${online.length} online · ${sum(p => p.slots - p.busy)} of ${sum(p => p.slots)} slots free · ${gb(sum(p => p.memoryBytes))} RAM total`;
}

function status(peer: Peer) {
  if (peer.paused) return "Paused";
  if (!peer.online) return "Offline";
  return `${peer.cpus} CPUs · ${gb(peer.freeBytes)} of ${gb(peer.memoryBytes)} RAM free · ${gb(peer.diskFreeBytes ?? 0)} disk free`;
}

export function Computers() {
  const { data, problem, load, setData } = useLoad<PeerResponse>(PATH, {
    every: 15_000, again: (event) => event.type === "settings" && event.area === "brain",
  });
  const [editing, edit] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  async function send(action: string, id?: string, invite?: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (action === "use") {
        const model = data?.peers.find(peer => peer.id === id)?.model;
        await api("/api/agent/brain", { method: "PATCH", body: { peer: { id, model, consent: true } } });
        await load();
      } else {
        const result = await api<PeerResponse>(PATH, { body: { action, id, invite } });
        setData(result);
        const { check, warning } = result;
        if (check) setNotice(`Verified ${check.count.toLocaleString("en-US")} numbers in ${check.elapsedMs} ms. ${check.workers.map(w => w.name + " × " + w.shards).join(", ")}. ${check.retries} retries.`);
        if (warning) setError(warning);
      }
      edit("");
    } catch (e) {
      setError(problemText(e));
      void load();
    } finally { setBusy(false); }
  }

  if (!data) return <Problem text={problem} />;
  const linked = data.peers;
  return <Row title="Linked computers" line={problem ? "Capacity unavailable" : capacity(linked)} action={
    <div className="flex flex-wrap items-center gap-1">
      {linked.some(p => p.online) && !editing && <button type="button" disabled={busy} className={button.quiet} onClick={() => void send("check")}>Test connection</button>}
      <button type="button" className={button.plain} disabled={busy} onClick={() => { edit(editing === "link" ? "" : "link"); setError(""); }}>
        {editing === "link" ? "Cancel" : "Link computer"}
      </button>
    </div>
  }>
    {editing === "link" && <form autoComplete="off" className="flex gap-2" onSubmit={(event) => {
      event.preventDefault();
      void send("link", undefined, String(new FormData(event.currentTarget).get("invite")));
    }}>
      <input className={field} name="invite" required type="password" autoComplete="new-password" maxLength={80}
        aria-label="Pairing code" placeholder="Paste pairing code" />
      <button type="submit" className={button.strong} disabled={busy}>Link</button>
    </form>}
    {linked.map(peer => {
      const { id, model } = peer;
      const active = id === data.activePeerId;
      return <div className="grid gap-2 border-t border-[var(--color-rule)] py-3 text-[13px]" key={id}>
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <p className="wrap-anywhere text-sm font-medium">{peer.name}{active && " · Selected brain"}</p>
            <p className="text-[var(--color-fg-muted)]">{problem ? "Status unavailable" : status(peer)}
              {!problem && peer.online && model && peer.modelListening === false && " · Waiting for model"}</p>
          </div>
          <Switch on={!peer.paused} disabled={busy} label={`Allow work on ${peer.name}`}
            onChange={on => void send(on ? "resume" : "pause", id)} />
        </div>
        {editing === id ?
          <div className="flex flex-wrap items-center gap-2">
            <p className="basis-full wrap-anywhere">Send conversations, saved notes and tool results to {model} on {peer.name}?</p>
            <button type="button" className={button.strong} disabled={busy || !peer.online || !model || peer.modelListening === false} onClick={() => void send("use", id)}>Use model</button>
            <button type="button" className={button.quiet} disabled={busy} onClick={() => edit("")}>Cancel</button>
          </div> :
          <div className="flex flex-wrap gap-1">
            {peer.online && model && peer.modelListening !== false && !active && <button type="button" disabled={busy} className={button.plain} onClick={() => edit(id)}>Use model</button>}
            <button type="button" disabled={busy} className={button.quiet} aria-label={`Unlink ${peer.name}`} onClick={() => void send("unlink", id)}>Unlink</button>
          </div>}
      </div>;
    })}
    {notice && <p className="mt-2 text-[13px] text-[var(--color-fg-muted)]" role="status">{notice}</p>}
    <Problem text={error || problem} />
  </Row>;
}
