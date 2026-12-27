"use client";

import { useId, useState, useSyncExternalStore, type ReactNode } from "react";
import { ChevronDown, CircleDot, History, Loader2, PanelRight, Pencil, Settings2, SquarePen, Trash2, X } from "lucide-react";
import { useDialogFocus } from "@/components/use-focus-trap";
import type { AgentSettings } from "@/lib/agent-runtime/preferences-types";
import type { TurnRequest } from "@/lib/agent-runtime/types";
import type { ProjectNode, Service } from "@/lib/dokploy";
import { isSessionExpired, subscribeSessionExpiry } from "@/lib/session-expiry";
import { AgentComposer } from "./AgentComposer";
import { AgentContext, ProjectScope, type ScopeControls } from "./AgentContext";
import { AgentConversation, turnLabel } from "./AgentConversation";
import { ActionReceipts } from "./ActionReceipts";
import { AgentSettingsDialog } from "./AgentSettingsDialog";
import { DriverPicker } from "./DriverPicker";
import { useAgentSession } from "./use-agent-session";
import { useAgentSettings } from "./use-agent-settings";

interface ViewProps {
  projects: ProjectNode[];
  services: Service[];
  selectedProjectId: string | null;
}

type Scope = ScopeControls & { project: ProjectNode };
type Panel = "settings" | "context" | "history" | "driver";
const accessNames = { read: "Read only", ask: "Ask first", full: "Full access" };
const icon = "grid size-9 shrink-0 place-items-center rounded-lg text-fg-muted hover:bg-surface-hover hover:text-fg disabled:opacity-50 sm:size-10";
const link = "font-medium text-brand underline underline-offset-4";

// A workspace poll can revoke one app without removing the project. Remount
// before displaying another frame of its prompts, reviews or settings.
function scopeKey(project: ProjectNode, environmentId: string, services: Service[]) {
  const inScope = (id: string) => !environmentId || environmentId === id;
  return JSON.stringify([
    project.projectId, environmentId,
    project.environments.map(e => e.environmentId).filter(inScope).sort(),
    services.filter(s => s.projectId === project.projectId && inScope(s.environmentId))
      .map(s => [s.environmentId, s.kind, s.id]).sort(),
  ]);
}

export function AgentView(props: ViewProps) {
  const expired = useSyncExternalStore(subscribeSessionExpiry, isSessionExpired, () => false);
  return (
    <section aria-label="Agent" className="h-[clamp(25.5rem,calc(100dvh-14.5rem),55rem)] overflow-hidden rounded-2xl border border-border bg-bg-elevated sm:h-[clamp(27rem,calc(100dvh-16rem),55rem)] lg:h-[clamp(29rem,calc(100dvh-13rem),55rem)]">
      {expired ? <p role="alert" className="p-6 text-sm">Session expired. Sign in to reload Agent.</p>
        : <ChooseScope key={props.selectedProjectId ?? ""} {...props} />}
    </section>
  );
}

function ChooseScope({ projects, services, selectedProjectId }: ViewProps) {
  const [projectId, setProjectId] = useState(selectedProjectId ?? (projects.length === 1 ? projects[0].projectId : ""));
  const [environmentId, setEnvironmentId] = useState("");
  const project = projects.find(item => item.projectId === projectId);
  function onChange(id: string, environment: string) {
    setProjectId(id);
    setEnvironmentId(environment);
  }
  if (!project || (environmentId && !project.environments.some(item => item.environmentId === environmentId))) {
    return (
      <div className="mx-auto flex h-full max-w-sm flex-col justify-center gap-4 px-6">
        <h2 className="text-2xl font-semibold tracking-tight">Agent</h2>
        {project ? <p role="alert">This environment is unavailable.{" "}
          <button type="button" className={link} onClick={() => setEnvironmentId("")}>View all environments</button>
        </p> : projects.length ? (
          <>
            <p className="text-sm text-fg-muted">Choose a project to see its services and chats.</p>
            <div className="rounded-xl border border-border-control bg-surface px-3 py-1">
              <ProjectScope projects={projects} environmentId="" onChange={onChange} />
            </div>
          </>
        ) : <p className="text-sm text-fg-muted">Create a project to start a chat.</p>}
      </div>
    );
  }
  return <ScopedAgent key={scopeKey(project, environmentId, services)} scope={{ projects, project, environmentId, onChange }} />;
}

function Loading({ scope, error, reload }: { scope: Scope; error: string; reload: () => void }) {
  return (
    <div className="mx-auto flex h-full max-w-sm flex-col justify-center gap-4 px-6">
      {error ? (
        <>
          <ProjectScope {...scope} />
          <p role="alert" className="text-sm wrap-anywhere text-danger">{error}</p>
          <button type="button" onClick={reload} className="sy-button self-start">Reload session</button>
        </>
      ) : <p role="status" className="flex items-center justify-center gap-2 text-sm text-fg-muted">
        <Loader2 aria-hidden className="size-4 animate-spin" /> Loading project…
      </p>}
    </div>
  );
}

function ScopedAgent({ scope }: { scope: Scope }) {
  const preferences = useAgentSettings(scope.project.projectId);
  if (!preferences.settings) return <Loading scope={scope} error={preferences.error} reload={preferences.reload} />;
  return <Chat key={String(preferences.settings.canEdit)} scope={scope} preferences={preferences} settings={preferences.settings} />;
}

function Dialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const panel = useDialogFocus<HTMLDivElement>(close);
  const label = useId();
  return (
    <div className="fixed inset-0 z-[70] grid items-end justify-items-center sm:items-center sm:p-4">
      <div aria-hidden className="sy-overlay absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={close} />
      <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={label}
        className="sy-panel relative max-h-[90dvh] w-full max-w-md overflow-y-auto overscroll-contain rounded-t-2xl border border-border-strong bg-bg-elevated px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] shadow-2xl sm:rounded-2xl">
        <div className="sticky top-0 z-10 -mx-1 mb-2 flex items-center justify-between gap-3 bg-bg-elevated py-2">
          <h2 id={label} className="font-semibold tracking-tight">{title}</h2>
          <button type="button" aria-label={`Close ${title}`} onClick={close} className={icon}><X aria-hidden className="size-4" /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

function Chat({ scope, preferences, settings }: {
  scope: Scope;
  preferences: ReturnType<typeof useAgentSettings>;
  settings: AgentSettings;
}) {
  const { project, environmentId } = scope;
  const state = useAgentSession({ projectId: project.projectId, environmentId: environmentId || undefined },
    { live: true, settingsRevision: settings.revision });
  const { data, session, busy, driverId, error, refresh } = state;
  const [panel, setPanel] = useState<Panel>();
  const [conversation, setConversation] = useState(0);
  const [submission, setSubmission] = useState(0);
  const [stopped, setStopped] = useState(false);
  const [deleting, setDeleting] = useState<string>();
  const close = () => { setPanel(undefined); setDeleting(undefined); };
  // Reloading identity and settings also remounts the chat, revalidating its
  // history and access before any interrupted request can be retried.
  if (!data) return <Loading scope={scope} error={error} reload={preferences.reload} />;

  const driver = data.drivers.find(item => item.id === driverId);
  const environmentLabel = (id: string) => project.environments.find(item => item.environmentId === id)?.name ?? id;
  const context = project.name + " / " + (environmentId ? environmentLabel(environmentId) : "All environments");
  const model = driver?.name ?? "Former connection";
  const custom = Object.keys(settings.toolRules ?? {}).length > 0;
  const access = custom ? "Custom" : accessNames[settings.access];
  const disabled = !!busy || preferences.loading;
  const handoff = !!session && session.activeDriver !== driverId;
  const last = session?.turns.at(-1);
  const suggestedServiceIds = last && last.kind !== "plan" && !last.tools?.length && last.artifact?.graphRevision === data.graph.graphRevision
    && !session?.approvals.some(item => item.status === "pending_approval")
    && !session?.turns.some(turn => turn.tools?.some(tool => tool.status === "pending_approval"))
    ? last.artifact.serviceIds : undefined;
  const sidebar = <AgentContext scope={{ ...scope, disabled }} graph={data.graph} environmentLabel={environmentLabel} refresh={refresh} />;

  function turn(input: TurnRequest) {
    setStopped(false);
    setSubmission(current => current + 1);
    return state.turn(input);
  }

  function stop() {
    state.stop();
    setStopped(true);
  }

  function select(id: string) {
    // Keep the first draft through session creation, even on interrupted reads.
    // A deliberate switch or new chat clears it.
    if (!id || session?.id !== id) {
      state.select(id);
      setStopped(false);
      setConversation(current => current + 1);
    }
    close();
  }

  return (
    <div className="grid h-full grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)] lg:grid-cols-[minmax(0,1fr)_clamp(16rem,23vw,19rem)]">
      <div className="flex min-h-0 min-w-0 flex-col [container-type:size]">
        <header className="flex shrink-0 flex-wrap items-center gap-y-0.5 border-b border-border px-2 py-2 sm:px-4 sm:py-3 md:flex-nowrap">
          <div className="mr-auto flex min-w-0 max-w-[calc(100%-9rem)] items-center gap-1 md:max-w-[28%]">
            <h2 className="truncate pl-1 text-base font-semibold tracking-tight sm:text-lg" title={settings.name}>
              <bdi>{settings.name}</bdi>
            </h2>
            <button type="button" title="Rename Agent" aria-label="Rename Agent" aria-haspopup="dialog" disabled={disabled}
              className={icon} onClick={() => setPanel("settings")}><Pencil aria-hidden className="size-4" /></button>
          </div>
          <button type="button" aria-label="Choose driver" title={`${context} · ${model} · ${access}`}
            onClick={() => setPanel("driver")} aria-haspopup="dialog" disabled={disabled}
            className="order-last flex min-h-8 w-full min-w-0 items-center gap-1.5 rounded-lg px-1 text-xs text-fg-muted hover:bg-surface-hover disabled:opacity-70 sm:text-[13px] md:order-none md:ml-2 md:w-auto md:min-w-40 md:px-2">
            <CircleDot aria-hidden className="size-3.5 shrink-0 text-brand max-[360px]:hidden" />
            <bdi className="truncate">{project.name} / {environmentId ? environmentLabel(environmentId) : <>All<span className="max-sm:sr-only"> environments</span></>}</bdi>
            <span aria-hidden>·</span><bdi className="max-w-[44%] shrink-0 truncate font-medium text-fg">{model}</bdi>
            <ChevronDown aria-hidden className="size-3 shrink-0" />
            <span className={custom || settings.access === "full" ? "shrink-0 font-medium text-warn" : "shrink-0"}>{access}</span>
          </button>
          <button type="button" title="Project context" aria-label="Project context" aria-haspopup="dialog"
            className={icon + " lg:hidden"} onClick={() => setPanel("context")}><PanelRight aria-hidden className="size-4" /></button>
          <button type="button" title="Agent settings" aria-label="Agent settings" aria-haspopup="dialog" disabled={disabled}
            className={icon} onClick={() => setPanel("settings")}><Settings2 aria-hidden className="size-4" /></button>
          <button type="button" title="Chat history" aria-label="Chat history" aria-haspopup="dialog" disabled={disabled}
            className={icon} onClick={() => setPanel("history")}><History aria-hidden className="size-4" /></button>
          <button type="button" title="New chat" aria-label="New chat" disabled={disabled}
            className={icon} onClick={() => select("")}><SquarePen aria-hidden className="size-4" /></button>
        </header>

        <AgentConversation key={conversation} session={session} drivers={data.drivers} graph={data.graph}
          projectName={project.name} environmentLabel={environmentLabel} settings={settings}
          pendingPrompt={state.pendingPrompt} partial={state.partial} progress={state.progress || busy} submission={submission}
          disabled={disabled || handoff} decide={state.decide} refresh={refresh} turn={turn} />
        <div className="max-h-16 shrink-0 overflow-auto px-4 text-xs leading-relaxed text-fg-muted sm:px-7">
          {error && <p role="alert" className="py-1 text-sm wrap-anywhere text-danger">{error}{" "}
            <button type="button" disabled={disabled} onClick={preferences.reload} className={link}>Reload session</button>
          </p>}
          {stopped && !error && !busy && <p role="status" className="pb-1">Stopped waiting for the reply.{" "}
            <button type="button" className={link} disabled={disabled} onClick={() => { setStopped(false); refresh(); }}>
              Refresh history
            </button>{" "}before repeating a tool request.
          </p>}
          {handoff ? (
            <p role="status" className="py-1 text-warn">Switch drivers before sending.{" "}
              <button type="button" className={link} disabled={disabled} onClick={() => setPanel("driver")}>Review switch</button>
            </p>
          ) : driverId !== "builtin" && (
            <p className="pb-1 wrap-anywhere">
              {!driver?.available && <span className="text-warn">Connection unconfirmed. </span>}
              <bdi>{model}</bdi> may receive your redacted question, project details, tool results and session summaries. Keep secrets out.
            </p>
          )}
        </div>
        <AgentComposer key={"draft-" + conversation} graph={data.graph} projectName={project.name} environmentLabel={environmentLabel}
          settings={settings} driverId={driverId} disabled={disabled || handoff} suggestedServiceIds={suggestedServiceIds}
          onTurn={turn} onStop={state.canStop ? stop : undefined} />
      </div>

      {panel === "context" ? <Dialog title="Project context" close={close}>{sidebar}</Dialog> : (
        <aside aria-label="Project context" tabIndex={0}
          className="hidden min-w-0 overflow-y-auto overscroll-contain border-l border-border bg-surface px-5 py-4 lg:block">
          {sidebar}
        </aside>
      )}
      {panel === "settings" && <AgentSettingsDialog settings={settings} projectName={project.name}
        save={preferences.save} error={preferences.error} close={close} />}
      {panel === "driver" && (
        <Dialog title="Choose driver" close={close}>
          <p className="mb-3 text-sm wrap-anywhere text-fg-muted">{context}</p>
          <DriverPicker drivers={data.drivers} driverId={driverId} session={session} disabled={disabled}
            onChange={state.setChoice} onHandoff={state.handoff} />
          {error && <p role="alert" className="mt-3 text-sm text-danger">{error}</p>}
          <button type="button" onClick={close} disabled={disabled} className="sy-button mt-4">Done</button>
        </Dialog>
      )}
      {panel === "history" && (
        <Dialog title="Chat history" close={close}>
          <ActionReceipts projectId={project.projectId} environmentId={environmentId || undefined} />
          <p className="mb-3 text-sm wrap-anywhere text-fg-muted">{context}</p>
          {data.sessions.length ? (
            <ul className="space-y-1">
              {data.sessions.map(item => (
                <li key={item.id} className="flex flex-wrap items-center gap-1">
                  <button type="button" disabled={disabled} onClick={() => select(item.id)} aria-current={session?.id === item.id}
                    className="block min-w-0 flex-1 rounded-xl px-3 py-2 text-left hover:bg-surface-hover aria-current:bg-brand-soft">
                    <span dir="auto" className="line-clamp-2 text-sm wrap-anywhere">{item.turns.length ? turnLabel(item.turns[0], item.approvals) : "Untitled chat"}</span>
                    <span className="text-xs text-fg-muted">{new Date(item.updatedAt).toLocaleString()} · {item.turns.length} {item.turns.length === 1 ? "turn" : "turns"}</span>
                  </button>
                  <button type="button" className={icon} disabled={disabled}
                    aria-label={"Delete chat from " + new Date(item.createdAt).toLocaleString()}
                    aria-expanded={deleting === item.id} onClick={() => setDeleting(deleting === item.id ? undefined : item.id)}>
                    <Trash2 aria-hidden className="size-4" />
                  </button>
                  {deleting === item.id && <div className="w-full rounded-xl border border-border-strong p-3 text-sm">
                    <p>Delete this chat and its pending reviews? Past action receipts stay in History.</p>
                    <div className="mt-3 flex flex-wrap justify-end gap-2">
                      <button type="button" className="sy-button" disabled={disabled} onClick={() => setDeleting(undefined)}>Cancel</button>
                      <button type="button" className="sy-button text-danger" disabled={disabled} onClick={async () => {
                        const active = session?.id === item.id;
                        if (await state.remove(item.id) && active) {
                          setConversation(value => value + 1);
                          setStopped(false);
                        }
                        close();
                      }}>Delete chat</button>
                    </div>
                  </div>}
                </li>
              ))}
            </ul>
          ) : <p className="text-sm">No chats in this view yet.</p>}
        </Dialog>
      )}
    </div>
  );
}
