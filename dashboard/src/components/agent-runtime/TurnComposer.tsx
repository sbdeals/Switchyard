import { useState, type FormEvent } from "react";
import { ClipboardList, Network, Send, Stethoscope } from "lucide-react";
import type { MutationKind, TurnRequest } from "@/lib/agent-runtime/types";
import type { UnifiedContextSnapshot } from "@/lib/context-graph/types";

const quick = "inline-flex items-center gap-1.5 rounded-lg border border-[var(--color-border-strong)] px-2.5 py-2 hover:bg-[var(--color-surface-hover)] disabled:opacity-50";
const field = "min-w-0 rounded-lg border border-[var(--color-border-control)] bg-[var(--color-surface)] px-2 py-2";

export function TurnComposer({ graph, environmentName, disabled, onTurn }: {
  graph: UnifiedContextSnapshot;
  environmentName: (id: string) => string;
  disabled: boolean;
  onTurn: (request: TurnRequest) => Promise<boolean>;
}) {
  const [planning, setPlanning] = useState(false);
  const [action, setAction] = useState<MutationKind>("service.deploy");
  const [target, setTarget] = useState("");
  const service = graph.services.find((item) => item.serviceId === target);
  const references = service?.envShape.filter((item) => item.scope !== "service" && item.isPresent
    && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(item.key)) ?? [];

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const prompt = String(data.get("prompt") ?? "").trim();
    if (!planning && !prompt) return;
    const request: TurnRequest = { kind: planning ? "plan" : "ask", prompt: prompt || undefined };
    if (planning) {
      request.action = action;
      if (action === "blueprint.apply") {
        if (!graph.scope.environmentId) return;
        request.templateId = String(data.get("templateId"));
      } else {
        if (!service) return;
        request.targetServiceId = service.serviceId;
        if (action === "env.update") {
          const reference = references.find((item) => `${item.scope}.${item.key}` === data.get("reference"));
          if (!reference || reference.scope === "service") return;
          request.envKey = String(data.get("envKey"));
          request.referenceScope = reference.scope;
          request.referenceKey = reference.key;
        }
      }
    }
    if (await onTurn(request)) {
      form.reset();
      setPlanning(false);
      setAction("service.deploy");
      setTarget("");
    }
  }

  return (
    <form onSubmit={submit} autoComplete="off" className="space-y-3 border-t border-[var(--color-border-strong)] pt-4 text-xs">
      <div className="flex flex-wrap gap-2">
        <button type="button" className={quick} disabled={disabled} onClick={() => void onTurn({ kind: "diagnose" })}>
          <Stethoscope aria-hidden className="size-3.5" /> Diagnose Issues
        </button>
        <button type="button" className={quick} disabled={disabled} aria-expanded={planning} onClick={() => setPlanning(!planning)}>
          <ClipboardList aria-hidden className="size-3.5" /> Plan Changes
        </button>
        <button type="button" className={quick} disabled={disabled} onClick={() => void onTurn({ kind: "ask", prompt: "Inspect topology and service dependencies." })}>
          <Network aria-hidden className="size-3.5" /> Inspect Topology
        </button>
      </div>
      {planning && (
        <fieldset disabled={disabled} className="grid min-w-0 gap-2 sm:grid-cols-2">
          <legend className="mb-2 text-[var(--color-fg-muted)]">Propose a change for human review</legend>
          <select aria-label="Proposed action" className={field} value={action}
            onChange={(event) => { setAction(event.target.value as MutationKind); setTarget(""); }}>
            <option value="service.deploy">Deploy service</option>
            <option value="service.restart">Restart service</option>
            <option value="env.update">Set shared variable reference</option>
            <option value="blueprint.apply" disabled={!graph.scope.environmentId}>Add template to environment</option>
          </select>
          {action === "blueprint.apply" ? (
            <input className={field} name="templateId" aria-label="Dokploy template ID" placeholder="Dokploy template ID" required maxLength={128} pattern="[A-Za-z0-9_\-]{1,128}" />
          ) : (
            <select aria-label="Target service" className={field} required value={service?.serviceId ?? ""} onChange={(event) => setTarget(event.target.value)}>
              <option value="">Choose service</option>
              {graph.services.map((item) => (
                <option key={item.serviceId} value={item.serviceId}>{environmentName(item.environmentId)} / {item.name} · {item.serviceId}</option>
              ))}
            </select>
          )}
          {action === "env.update" && <>
            <input key={`key-${target}`} className={field} required name="envKey" aria-label="Service variable name" placeholder="Service variable name" maxLength={128} pattern="[A-Za-z_][A-Za-z0-9_]{0,127}" />
            <select key={target} className={field} name="reference" aria-label="Shared variable" required>
              <option value="">{service && !references.length ? "No shared variables" : "Choose shared variable"}</option>
              {references.map(({ scope, key }) => <option key={`${scope}.${key}`} value={`${scope}.${key}`}>{scope}.{key}</option>)}
            </select>
          </>}
        </fieldset>
      )}
      <textarea
        name="prompt"
        spellCheck={false}
        aria-label="Message to agent"
        placeholder={planning ? "Optional instructions for this plan…" : "Ask about this project…"}
        rows={2}
        maxLength={4096}
        required={!planning}
        disabled={disabled}
        className="block w-full resize-y rounded-xl border border-[var(--color-border-control)] bg-[var(--color-surface)] p-3 text-sm focus:border-[var(--color-brand)]"
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[var(--color-fg-muted)]">Read-only until approval. Keep credentials out of prompts.</p>
        <button type="submit" disabled={disabled} className="inline-flex items-center gap-2 rounded-lg bg-[var(--color-brand-strong)] px-3 py-2.5 font-medium text-white hover:bg-[var(--color-brand-deep)] disabled:opacity-50">
          <Send aria-hidden className="size-3.5" /> {planning ? "Generate plan" : "Send"}
        </button>
      </div>
    </form>
  );
}
