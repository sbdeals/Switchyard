import { useState } from "react";
import { AudioLines, Mic, Server, Volume2, X } from "lucide-react";
import { useDialogFocus } from "@/components/use-focus-trap";
import { ApiError } from "@/lib/api-client";
import { studioFetch } from "./request";
import type { CallAgent } from "@/lib/call-agent/types";
import styles from "./Studio.module.css";

const services = [
  { id: "whisper", name: "Whisper", role: "Transcription", icon: Mic },
  { id: "ollama", name: "Ollama", role: "Reply generation", icon: Server },
  { id: "piper", name: "Piper", role: "Speech synthesis", icon: Volume2 },
] as const;
type Health = Record<typeof services[number]["id"], boolean>;

export function VoiceSetup({ agent, orgId, canEdit, onChange, onClose }: {
  agent: CallAgent;
  orgId: string;
  canEdit: boolean;
  onChange: (draft: CallAgent) => void;
  onClose: () => void;
}) {
  const dialog = useDialogFocus<HTMLDivElement>(onClose);
  const [localOnly, setLocalOnly] = useState(agent.localOnly);
  const [health, setHealth] = useState<Health | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");

  async function probe() {
    if (checking) return;
    setChecking(true);
    setError("");
    setHealth(null);
    try {
      const response = await studioFetch(orgId, "probe", {
        method: "POST", signal: AbortSignal.timeout(12_000),
      });
      setHealth(await response.json());
    } catch (error) {
      setError(error instanceof ApiError ? error.message : "Could not check voice services. Try again.");
    } finally {
      setChecking(false);
    }
  }

  return (
    <div className={styles.overlay}>
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby="voice-title" className={styles.voice}>
        <header className="flex items-center justify-between gap-2">
          <h2 id="voice-title" className="flex items-center gap-2 text-base font-semibold">
            <AudioLines size={18} aria-hidden /> Voice setup
          </h2>
          <button type="button" className={styles.button} data-autofocus aria-label="Close voice setup" onClick={onClose}>
            <X size={16} aria-hidden />
          </button>
        </header>
        <div className="grid gap-2">
          <label className={styles.check}>
            <input type="checkbox" disabled={!canEdit} checked={localOnly} onChange={event => setLocalOnly(event.target.checked)} />
            Require local SIP intake
          </label>
          <p className={styles.muted}>Local mode accepts only signed SIP relay requests. Keep your relay and voice services on a private network.</p>
          {!localOnly && <p role="status" className="text-warn">Signed Twilio relay requests are also allowed. Twilio may process caller data outside your network.</p>}
        </div>
        <section className="grid gap-2" aria-labelledby="voice-stack">
          <h3 id="voice-stack" className="font-semibold">Local voice services</h3>
          <p className={styles.muted}>The simulator runs in this browser. SIP audio uses the services configured on your dashboard server.</p>
          <ul aria-live="polite" aria-atomic="true">
            {services.map(({ id, name, role, icon: Icon }) => (
              <li key={id} className="flex flex-wrap items-center gap-x-2 border-b border-border-strong py-2">
                <Icon size={15} className="text-violet" aria-hidden /> {name} <span className={styles.muted}>{role}</span>
                {health && (
                  <span className={health[id] ? "ml-auto text-ok" : "ml-auto text-warn"}>
                    {health[id] ? "Reachable" : "Unavailable"}
                  </span>
                )}
              </li>
            ))}
          </ul>
          {error && <p role="alert" className="text-danger">{error}</p>}
          {canEdit && (
            <button type="button" className={styles.button} aria-disabled={checking} aria-busy={checking} onClick={probe}>
              {checking ? "Checking…" : "Check local services"}
            </button>
          )}
        </section>
        {canEdit ? (
          <>
            <section className="grid gap-2" aria-labelledby="voice-relay">
              <h3 id="voice-relay" className="font-semibold">Connect a relay</h3>
              <p className={styles.muted}>Configure the dashboard server with these routing IDs and the relay secret. Send signed requests to <code>/api/call-agent/webhook</code>.</p>
              {agent.id ? (
                <pre className={styles.routing}>SWITCHYARD_CALL_ORG_ID={orgId}{"\n"}SWITCHYARD_CALL_AGENT_ID={agent.id}</pre>
              ) : <p>Save this agent to get its routing IDs.</p>}
            </section>
            <footer className="flex flex-wrap items-center justify-end gap-2">
              {localOnly !== agent.localOnly && <p className={styles.muted}>Save the agent to activate changes.</p>}
              <button type="button" className={styles.primary} onClick={() => {
                if (localOnly !== agent.localOnly) onChange({ ...agent, localOnly });
                onClose();
              }}>
                {localOnly === agent.localOnly ? "Done" : "Apply to draft"}
              </button>
            </footer>
          </>
        ) : <p className={styles.muted}>Only admins and owners can change settings or check services.</p>}
      </div>
    </div>
  );
}
