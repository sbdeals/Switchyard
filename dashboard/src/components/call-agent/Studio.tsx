"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, AudioLines, Check, GitBranch, PhoneCall, PhoneIncoming, Save, ShieldCheck, Trash2 } from "lucide-react";
import { ApiError } from "@/lib/api-client";
import { studioFetch } from "./request";
import { SessionExpiredBanner } from "@/lib/client-actions";
import { createPreset } from "@/lib/call-agent/presets";
import { parseAgent, ValidationError } from "@/lib/call-agent/validation";
import type { CallAgent, FlowNodeId } from "@/lib/call-agent/types";
import { Board } from "./Board";
import { Designer, type Section } from "./Designer";
import { Flow } from "./Flow";
import { Simulator } from "./Simulator";
import { VoiceSetup } from "./VoiceSetup";
import styles from "./Studio.module.css";

interface StudioProps {
  initialAgents: CallAgent[];
  canEdit: boolean;
  orgId: string;
}

export function Studio({ initialAgents, canEdit, orgId }: StudioProps) {
  const [agents, setAgents] = useState(initialAgents);
  const [baseline, setBaseline] = useState(() => initialAgents[0] ?? createPreset("plumber"));
  const [agent, setAgent] = useState(baseline);
  const [section, setSection] = useState<Section>("greeting");
  const [node, setNode] = useState<FlowNodeId>("greeting");
  const [session, setSession] = useState(0);
  const [board, setBoard] = useState(false);
  const [alerts, setAlerts] = useState(0);
  const [refreshKey, setRefreshKey] = useState(0);
  const [setup, setSetup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [accessError, setAccessError] = useState("");
  const [status, setStatus] = useState("");
  const boardButton = useRef<HTMLButtonElement>(null);
  const dirty = JSON.stringify(agent) !== JSON.stringify(baseline);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  function change(next: CallAgent) {
    setAgent(next);
    setError("");
    setStatus("");
  }

  function load(next: CallAgent) {
    if (dirty && !window.confirm("Discard this draft and start a new simulation?")) return;
    change(next);
    setBaseline(next);
    setSection("greeting");
    setNode("greeting");
    setSession((value) => value + 1);
  }

  async function persist(remove = false) {
    if (!canEdit || busy) return;
    if (remove && (!agent.id || !window.confirm(`Delete “${baseline.name}” and discard any edits? Existing calls will stay on the board.`))) return;
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const url = "agents" + (agent.id ? "/" + encodeURIComponent(agent.id) : "");
      if (remove) {
        await studioFetch(orgId, url, { method: "DELETE" });
        const remaining = agents.filter((entry) => entry.id !== agent.id);
        setAgents(remaining);
        const next = remaining[0] ?? createPreset("plumber");
        setBaseline(next);
        change(next);
        setSession((value) => value + 1);
        setSection("greeting");
        setNode("greeting");
        setStatus("Agent deleted");
      } else {
        const response = await studioFetch(orgId, url, {
          method: agent.id ? "PUT" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(parseAgent(agent)),
        });
        const { agent: saved }: { agent: CallAgent } = await response.json();
        setAgents([saved, ...agents.filter((entry) => entry.id !== saved.id)]);
        setBaseline(saved);
        setAgent(saved);
        setStatus("Agent saved");
      }
    } catch (cause) {
      setError(cause instanceof ApiError || cause instanceof ValidationError
        ? cause.message : "Could not update this agent. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  function viewBoard() {
    setBoard(true);
    boardButton.current?.focus();
  }

  function editNode(id: FlowNodeId) {
    if (id === "complete") return viewBoard();
    const next = id === "voicemail" ? "escalate" : id;
    setSection(next);
    document.getElementById("settings-" + next)?.focus();
  }

  if (accessError) {
    return (
      <div className={styles.studio}>
        <h1 className={styles.title}>Call Agent Studio</h1>
        <p className={styles.error} role="alert">{accessError}</p>
        <button className={styles.primary} onClick={() => window.location.reload()}>Reload studio</button>
      </div>
    );
  }

  return (
    <div className={styles.studio}>
      <SessionExpiredBanner />
      <header>
        <Link
          className={styles.back} href="/" prefetch={false}
          onNavigate={(event) => { if (dirty && !window.confirm("Discard unsaved agent edits?")) event.preventDefault(); }}
        >
          <ArrowLeft size={14} /> Services
        </Link>
        <h1 className={styles.title}>
          <span><PhoneIncoming size={21} /></span>
          Call Agent Studio
        </h1>
        <div className={styles.toolbar}>
          <div role="group" aria-label="Studio views" className={styles.views}>
            <button aria-pressed={!board} onClick={() => setBoard(false)}>
              <GitBranch size={16} /> Designer
            </button>
            <button ref={boardButton} aria-pressed={board} onClick={viewBoard}
              aria-live={board ? "off" : "polite"} aria-atomic="true">
              <PhoneCall size={16} /> Live call board
              {alerts > 0 && <span className={styles.alerts}>{alerts}<span className="sr-only"> alerts</span></span>}
            </button>
          </div>
          {!board && (
            <div className={styles.actions}>
              <span role="status" className={styles.muted}>
                {!canEdit ? "Preview only" : status ? <><Check size={14} /> {status}</> : dirty ? "Unsaved edits" : !agent.id && "Draft"}
              </span>
              {agents.length > 0 && (
                <select
                  aria-label="Saved agents" value={agent.id} disabled={busy}
                  onChange={(event) => load(agents.find((item) => item.id === event.target.value) ?? createPreset("plumber"))}
                >
                  <option value="">New agent</option>
                  {agents.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              )}
              {canEdit && agent.id && (
                <button className={styles.button} disabled={busy} aria-label="Delete agent" title="Delete agent" onClick={() => persist(true)}>
                  <Trash2 size={15} />
                </button>
              )}
              <button className={styles.button} disabled={busy} aria-haspopup="dialog" onClick={() => setSetup(true)}>
                {agent.localOnly ? <ShieldCheck size={16} className="text-ok" /> : <AudioLines size={16} />}
                {agent.localOnly ? "Local voice" : "Voice setup"}
              </button>
              {canEdit && (
                <button className={styles.primary} aria-disabled={busy} aria-busy={busy} onClick={() => persist()}>
                  <Save size={15} /> {busy ? "Updating…" : "Save agent"}
                </button>
              )}
            </div>
          )}
        </div>
      </header>
      <div hidden={board}>
        {error && <p role="alert" className={styles.error}>{error}</p>}
        <nav aria-label="Designer sections" className={styles.jump}>
          <a href="#designer-title">Settings</a>
          <a href="#flow-title">Call flow</a>
          <a href="#simulator-title">Simulator</a>
        </nav>
        <div className={styles.design}>
          <Designer
            agent={agent} disabled={busy} section={section}
            onChange={change} onSection={setSection} onPreset={(preset) => load(createPreset(preset))}
          />
          <Flow agent={agent} active={node} onSelect={editNode} />
          <Simulator
            key={session} agent={agent} orgId={orgId} canEdit={canEdit} onNode={setNode}
            onSaved={() => setRefreshKey((key) => key + 1)} onViewBoard={viewBoard}
          />
        </div>
      </div>
      <div hidden={!board}>
        <Board orgId={orgId} canEdit={canEdit} onAlerts={setAlerts} onAccessDenied={setAccessError} refreshKey={refreshKey} />
      </div>
      {setup && (
        <VoiceSetup
          agent={agent} canEdit={canEdit} orgId={orgId}
          onChange={change} onClose={() => setSetup(false)}
        />
      )}
    </div>
  );
}
