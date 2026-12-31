"use client";

import { useState } from "react";
import { api, problemText } from "@/agent/components/shell/api";
import { button, field, Problem, Switch } from "@/agent/components/shell/panel-ui";
import { useLoad } from "@/agent/components/shell/use-load";
import { CALLS, cloudVoice, type CallProvider, type CallSettings } from "@/agent/lib/voice/providers";
import { Row } from "./Section";

const PATH = "/api/agent/voice/live";

export function CallSettingsRow() {
  const { data, problem, setData, load } = useLoad<CallSettings>(PATH, {
    again: (event) => event.type === "settings" && (event.area === "voice" || event.area === "brain"),
  });
  const [choice, choose] = useState<CallProvider | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function save(body: Record<string, unknown>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if ("private" in body || "selfHostedPeer" in body) {
        await api("/api/agent/brain", { method: "PATCH", body });
        await load();
      } else setData(await api<CallSettings>(PATH, { method: "PATCH", body }));
      choose(null);
    } catch (e) { setError(problemText(e)); }
    finally { setBusy(false); }
  }

  if (!data) return <Problem text={problem} />;
  const { provider, keys } = data;
  const blocked = data.private || data.limited;
  // Privacy can change in another window while the owner is choosing a provider.
  const editing = choice !== null && !(blocked && cloudVoice(choice));
  const selected = editing ? choice : provider;
  const cloud = cloudVoice(selected);
  const key = cloud ? keys[selected] : null;
  const saved = (["openai", "google"] as const).filter(id => keys[id] === "voice");
  const remove = saved.map(id =>
    <button key={id} type="button" className={button.quiet} disabled={busy}
      onClick={() => void save({ provider: id, forget: true })}>Remove {CALLS[id]} key</button>);
  // Talk uses Switchyard while a saved cloud provider is blocked. Keep its preference visible.
  const local = "Audio stays here. Your selected brain gets the text and can use tools.";
  const line = cloud && blocked
    ? `Calls use Switchyard while ${data.private ? "self-hosted only is on" : "a monthly limit is set"}. ${local}`
    : selected === "agent" ? local
    : selected === "amphion" ? "Conversation only. Audio goes to your AmphionLive server through a local connection."
      : `Conversation only. ${selected === "openai" ? "OpenAI" : "Google"} receives your audio and bills your API account.`;
  return <>
    {data.on && <Row title="Hands-free calls" line={line} action={
      <select aria-label="Hands-free provider" className={field} value={selected} aria-disabled={busy || undefined}
        onChange={(event) => {
          if (busy) return;
          const next = event.target.value as CallProvider;
          setError("");
          choose(next === provider || next === "agent" ? null : next);
          if (next === "agent" && next !== provider) void save({ provider: next });
        }}>
        {Object.entries(CALLS).map(([value, name]) =>
          <option key={value} value={value} disabled={blocked && (value === "google" || value === "openai")}>
            {name}{value === selected && cloud && blocked ? " (paused)" : ""}
          </option>)}
      </select>
    }>
      {editing && <form key={selected} className="grid gap-2" autoComplete="off" onSubmit={(event) => {
        event.preventDefault();
        const typed = new FormData(event.currentTarget).get("key");
        void save({ provider: selected, consent: true, ...(typed ? { key: typed } : {}) });
      }}>
        {cloud && (key
          ? <p className="text-[13px] text-[var(--color-fg-muted)]">Uses your saved {selected === "openai" ? "OpenAI" : "Google"} API key.</p>
          : <input className={field} name="key" type="password" autoComplete="new-password" required maxLength={1000} aria-label="API key" placeholder="API key" />)}
        <div className="flex gap-2">
          <button type="submit" className={button.strong} disabled={busy}>Use {CALLS[selected]}</button>
          <button type="button" className={button.quiet} disabled={busy} onClick={() => { choose(null); setError(""); }}>Cancel</button>
        </div>
      </form>}
      {!editing && !cloud && data.limited && <p className="text-[13px] text-[var(--color-fg-muted)]">Cloud calls are off while a monthly limit is set.</p>}
      {!editing && cloud && !blocked && !key && <button type="button" className={button.plain} disabled={busy}
        onClick={() => choose(selected)}>Add {CALLS[selected]} API key</button>}
      {!editing && remove}
    </Row>}
    {!data.on && saved.length > 0 && <Row title="Saved voice keys">{remove}</Row>}
    {(data.hasLocal || data.private || data.peerId) && <Row title="Self-hosted only"
      line={data.peerId ? `Use ${data.peerName}. Block cloud models, helpers and calls.` : "Use the local brain. Block cloud models, helpers and calls."}
      action={<Switch on={data.private} label="Self-hosted only" disabled={busy}
        onChange={(on) => void save(on && data.peerId ? { selfHostedPeer: data.peerId } : { private: on })} />} />}
    <Problem text={error || problem} />
  </>;
}
