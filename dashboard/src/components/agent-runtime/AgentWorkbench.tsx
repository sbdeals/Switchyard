"use client";

import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { Bot, Loader2, ShieldCheck, X } from "lucide-react";
import { useDialogFocus } from "@/components/use-focus-trap";
import type { ProjectNode, Service } from "@/lib/dokploy";
import { isSessionExpired, subscribeSessionExpiry } from "@/lib/session-expiry";
import type { AgentSession } from "@/lib/agent-runtime/types";
import { ApprovalCard } from "./ApprovalCard";
import { ContextGraphSummary } from "./ContextGraphSummary";
import { DriverPicker, type DriverOption } from "./DriverPicker";
import { TurnComposer } from "./TurnComposer";
import { useAgentSession } from "./use-agent-session";

const select = "min-w-0 rounded-lg border border-[var(--color-border-control)] bg-[var(--color-surface)] px-2 py-2 text-xs";

type Resource = Pick<Service, "id" | "kind" | "projectId" | "environmentId">;

// A workspace poll can revoke access while leaving the project itself visible.
// Drop cached turns and approvals and re-fetch when scoped membership changes.
function scopeKey(project: ProjectNode, environmentId: string, services: Resource[]) {
  const inScope = (id: string) => !environmentId || environmentId === id;
  return JSON.stringify([
    project.projectId, environmentId,
    project.environments.map((e) => e.environmentId).filter(inScope).sort(),
    services.filter((s) => s.projectId === project.projectId && inScope(s.environmentId))
      .map((s) => `${s.environmentId}:${s.kind}:${s.id}`).sort(),
  ]);
}

export function AgentWorkbench({ projects, services = [], selectedProjectId, onClose }: {
  projects: ProjectNode[];
  services?: Resource[];
  selectedProjectId: string | null;
  onClose: () => void;
}) {
  const title = useId();
  const panel = useDialogFocus<HTMLElement>(onClose);
  const expired = useSyncExternalStore(subscribeSessionExpiry, isSessionExpired, () => false);
  const [projectId, setProjectId] = useState(selectedProjectId ?? (projects.length === 1 ? projects[0].projectId : ""));
  const [environmentId, setEnvironmentId] = useState("");
  const project = projects.find((item) => item.projectId === projectId);
  const hasScope = project && (!environmentId || project.environments.some((item) => item.environmentId === environmentId));

  return (
    <div className="fixed inset-0 z-[70]">
      <div className="sy-overlay absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={onClose} />
      <aside ref={panel} role="dialog" aria-modal="true" aria-labelledby={title}
        className="sy-panel absolute inset-y-0 right-0 flex w-full max-w-xl flex-col border-l border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] shadow-2xl">
        <header className="flex items-center justify-between border-b border-[var(--color-border-strong)] px-4 pt-[max(.75rem,env(safe-area-inset-top))] pb-3 sm:px-6">
          <h2 id={title} className="flex items-center gap-2 text-base font-semibold">
            <Bot aria-hidden className="size-5 text-[var(--color-brand)]" /> Agent Workbench
          </h2>
          <button type="button" onClick={onClose} aria-label="Close agent workbench"
            className="grid size-10 place-items-center rounded-lg hover:bg-[var(--color-surface-hover)]">
            <X className="size-4" />
          </button>
        </header>
        {expired ? <p role="alert" className="p-4 text-sm">Session expired. Sign in to reload the workbench.</p> : (
          <div className="flex flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-4 pt-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-6">
            <div className="grid grid-cols-2 gap-2">
              <select aria-label="Agent project" className={select} value={project?.projectId ?? ""}
                onChange={(event) => { setProjectId(event.target.value); setEnvironmentId(""); }}>
                <option value="">Choose project</option>
                {projects.map((item) => <option key={item.projectId} value={item.projectId}>{item.name}</option>)}
              </select>
              <select aria-label="Agent environment" className={select} disabled={!project} value={hasScope ? environmentId : ""}
                onChange={(event) => setEnvironmentId(event.target.value)}>
                <option value="">All environments</option>
                {project?.environments.map((item) => <option key={item.environmentId} value={item.environmentId}>{item.name}</option>)}
              </select>
            </div>
            {hasScope ? (
              <ScopedWorkbench key={scopeKey(project, environmentId, services)} project={project} environmentId={environmentId || undefined} />
            ) : project ? (
              <p role="alert" className="text-sm">
                This environment is unavailable.{" "}
                <button type="button" className="underline" onClick={() => setEnvironmentId("")}>View all environments</button>
              </p>
            ) : (
              <p className="py-12 text-center text-sm text-[var(--color-fg-muted)]">
                {projects.length ? "Choose a project to inspect its services." : "Create a project to start a session."}
              </p>
            )}
          </div>
        )}
      </aside>
    </div>
  );
}

function ScopedWorkbench({ project, environmentId }: { project: ProjectNode; environmentId?: string }) {
  const { data, session, driverId, busy, error, refresh, select: selectSession, setChoice, turn, handoff, decide } =
    useAgentSession({ projectId: project.projectId, environmentId });
  const environmentName = (id: string) => project.environments.find((env) => env.environmentId === id)?.name ?? id;
  const queue = session?.approvals.filter((item) => item.status === "pending_approval") ?? [];
  return (
    <>
      {data && (
        <>
          <select aria-label="Conversation" className={select} value={session?.id ?? ""} disabled={!!busy}
            onChange={(event) => selectSession(event.target.value)}>
            <option value="">New session</option>
            {data.sessions.map((item) => (
              <option key={item.id} value={item.id}>{new Date(item.createdAt).toLocaleString()} · {item.turns.length} turns · {item.id.slice(0, 6)}</option>
            ))}
          </select>
          <DriverPicker drivers={data.drivers} driverId={driverId} session={session} disabled={!!busy} onChange={setChoice} onHandoff={handoff} />
          <ContextGraphSummary graph={data.graph} disabled={!!busy} onRefresh={refresh} />
          {session?.turns.length ? <Conversation session={session} drivers={data.drivers} /> : (
            <div className="grid flex-1 place-content-center gap-2 py-8 text-center">
              <h3 className="text-sm font-medium">What would you like to inspect?</h3>
              <p className="text-xs text-[var(--color-fg-muted)]">Each reply uses the latest view of your apps and how they connect. Changes wait for your approval.</p>
            </div>
          )}
          {queue.length > 0 && (
            <section aria-label="Approval queue" className="space-y-3">
              <h3 className="flex items-center gap-2 text-sm font-semibold">
                <ShieldCheck aria-hidden className="size-4 text-[var(--color-warn)]" /> Approval Queue · {queue.length}
              </h3>
              {queue.map((approval) => (
                <ApprovalCard key={approval.id} approval={approval} environmentName={environmentName(approval.action.environmentId)}
                  disabled={!!busy} stale={approval.action.graphRevision !== data.graph.graphRevision}
                  onDecision={(decision) => decide(approval, decision)} />
              ))}
            </section>
          )}
        </>
      )}
      {busy && <p className="flex items-center gap-2 text-xs text-[var(--color-fg-muted)]" role="status"><Loader2 className="size-4 animate-spin" />{busy}</p>}
      {error && (
        <p role="alert" className="text-sm text-[var(--color-danger)]">
          {error} {!data && <button type="button" className="underline" onClick={refresh}>Reload session</button>}
        </p>
      )}
      {data && (
        <TurnComposer key={session?.id ?? ""} graph={data.graph} environmentName={environmentName}
          disabled={!!busy || (!!session && session.activeDriver !== driverId)} onTurn={turn} />
      )}
    </>
  );
}

function Conversation({ session, drivers }: { session: AgentSession; drivers: DriverOption[] }) {
  const log = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [session.id, session.turns.length, session.updatedAt]);
  return (
    <div ref={log} tabIndex={0} role="log" aria-label="Conversation history"
      className="max-h-[42dvh] shrink-0 space-y-5 overflow-y-auto p-1 text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere">
      {session.turns.map((turn) => (
        <div key={turn.id} className="space-y-2">
          <p dir="auto" className="ml-auto w-fit max-w-[90%] rounded-xl bg-[var(--color-brand-soft)] px-3 py-2">{turn.prompt || turn.kind}</p>
          <p className="text-xs font-medium text-[var(--color-fg-muted)]">
            {drivers.find((item) => item.id === turn.driverId)?.name ?? "Former connection"}
            {turn.source === "builtin" && turn.driverId !== "builtin" && " · Built-in analyzer"}
          </p>
          <p dir="auto">{turn.response}</p>
          {session.approvals.filter((item) => turn.approvalIds.includes(item.id) && item.status !== "pending_approval").map((item) => (
            <p key={item.id} role={item.status === "failed" || item.status === "approved" ? "alert" : "status"}
              className={item.status === "failed" || item.status === "approved" ? "text-[var(--color-danger)]" : "text-[var(--color-fg-muted)]"}>
              {item.action.kind} · <bdi>{item.action.targetName}</bdi> · {item.status}
              {item.status === "approved" && ". Execution unconfirmed. Check the service before proposing another change."}
              {item.status === "failed" && ". Check the service before trying again."}
            </p>
          ))}
        </div>
      ))}
    </div>
  );
}
