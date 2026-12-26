"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AnimatePresence, MotionConfig, motion } from "framer-motion";
import type { ServiceReferenceGraph } from "@/lib/service-references";
import type { FlowTab } from "@/lib/canvas-flow";
import { Activity, Bot, Boxes, BrainCircuit, Cable, History, RefreshCw, Network, LayoutGrid, FolderGit2, Search, ScrollText, Workflow } from "lucide-react";
import dynamic from "next/dynamic";
import { useSearchParams } from "next/navigation";
import type { Service, ProjectNode } from "@/lib/dokploy";
import { ServiceCard } from "@/components/ServiceCard";
import { BulkActionDialog } from "@/components/BulkActionDialog";
import { QuickDeployMenu } from "@/components/QuickDeployMenu";
import { BlueprintDialog } from "@/components/BlueprintDialog";
import { ProjectsPanel } from "@/components/ProjectsPanel";
import { ActivityPanel } from "@/components/ActivityPanel";
import { AgentWorkbench } from "@/components/agent-runtime/AgentWorkbench";
import { inspectorScope, WireBusInspector } from "@/components/wire-bus/WireBusInspector";
import { FlowCanvas } from "@/components/canvas/FlowCanvas";
import { aiCanvasGraph } from "@/components/canvas/AiModelNode";
import { AiNodeDialog } from "@/components/AiNodeDialog";
import { useAiNodes } from "@/components/use-ai-nodes";
import type { Point } from "@/lib/canvas-layout";
import { ServiceDrawer } from "@/components/service/ServiceDrawer";
import { DuplicateServiceDialog } from "@/components/service/DuplicateServiceDialog";
import { PanelErrorBoundary } from "@/components/PanelErrorBoundary";
import { GettingStarted } from "@/components/GettingStarted";
import { PlatformNav } from "@/components/platform/PlatformNav";
import { getWorkspaceScope, type OnboardingItem } from "@/lib/onboarding";
import { KeyboardShortcuts } from "@/components/KeyboardShortcuts";
import { CommandPalette } from "@/components/CommandPalette";
import type { CommandTarget } from "@/lib/command-palette";
import { shouldOpenCommandPalette } from "@/lib/shortcuts";
import { createProjectFavorites, favoritesFirst } from "@/lib/project-favorites";
import { previewLabel } from "@/lib/environment-preview";
import { EnvironmentPreviewDialog } from "@/components/EnvironmentPreviewBadge";
import { ConnectAgent } from "@/components/ConnectAgent";
import { ProjectLogs } from "@/components/ProjectLogs";
import { useServiceDeeplink } from "@/components/use-service-deeplink";
import { DeployNotifications } from "@/components/DeployNotifications";
import { useWorkspacePolling } from "@/components/use-workspace-polling";
import type { DeploymentEvent } from "@/lib/deploy-notifications";
import { DirtyGuardProvider, useGuardedNavigation } from "@/components/DirtyGuard";
import { cn } from "@/lib/utils";
import { SessionExpiredBanner } from "@/lib/client-actions";
import { isSessionExpired } from "@/lib/session-expiry";
import { refreshWorkspace } from "@/lib/workspace-refresh";
import {
  SERVICE_FILTERS,
  filterServices,
  readServiceFilter,
  serviceFilterShortcut,
  serviceFilterUrl,
  type ServiceFilter,
} from "@/lib/service-filter";
import { emptySelection, reconcileSelection, replaceSelection, toggleSelection } from "@/lib/bulk-selection";
import { BULK_ACTION_LABELS, type BulkAction } from "@/lib/bulk-actions";

const ReplayView = dynamic(() => import("./replay/ReplayView"), {
  loading: () => <p role="status" className="text-sm text-[var(--color-fg-muted)]">Opening Replay…</p>,
});

type View = "canvas" | "grid" | "logs" | "replay";
type ProjectPanel = "projects" | "agent" | "wires" | "activity";

const toolButton = "inline-flex items-center justify-center gap-1.5 rounded-lg border border-border-strong px-3 py-2 text-xs font-medium text-fg-muted enabled:hover:bg-surface enabled:hover:text-fg disabled:cursor-not-allowed disabled:opacity-60 max-lg:min-h-10";

type WorkspaceProps = {
  services: Service[];
  projects: ProjectNode[];
  graph: ServiceReferenceGraph;
  userId: string | null;
  notificationScope: string;
};

export function Workspace(props: WorkspaceProps) {
  return <DirtyGuardProvider key={props.userId}><WorkspaceContent {...props} /></DirtyGuardProvider>;
}

function WorkspaceContent({
  services: initialServices,
  projects: initialProjects,
  graph: initialGraph,
  notificationScope,
  userId,
}: WorkspaceProps) {
  const [view, setView] = useState<View>("canvas");
  const [duplicateSource, setDuplicateSource] = useState<Service | null>(null);
  const [panel, setPanel] = useState<ProjectPanel | null>(null);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [environmentId, setEnvironmentId] = useState<string>();
  const [previewId, setPreviewId] = useState<string>();
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [pins] = useState(() => createProjectFavorites(userId));
  const favorites = useSyncExternalStore(pins.subscribe, pins.getSnapshot, pins.getServerSnapshot);
  const [deployOpen, setDeployOpen] = useState(false);
  const [deployment, setDeployment] = useState<DeploymentEvent | null>(null);
  const { services, projects, graph, accessDenied } = useWorkspacePolling({
    services: initialServices,
    projects: initialProjects,
    graph: initialGraph,
  }, projectId);
  const currentProject = projects.some((p) => p.projectId === projectId) ? projectId : null;
  const drawer = useServiceDeeplink(services);
  const { navigate } = useGuardedNavigation();
  const { onDeployed } = drawer;
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);

  // Remember the last viewed project, including services opened by deep link,
  // after the guarded drawer closes to show project deletion confirmation.
  const activeProjectId = drawer.service?.projectId ?? null;
  if (activeProjectId !== null && activeProjectId !== selectedProjectId) {
    setSelectedProjectId(activeProjectId);
  }

  // A denied poll retains the snapshot for unsaved service edits. Drop scoped
  // tools and their cached data even if the sign-in banner was dismissed.
  if (accessDenied && panel) setPanel(null);
  if (accessDenied && paletteOpen) setPaletteOpen(false);
  if (accessDenied && previewId) setPreviewId(undefined);
  useEffect(() => {
    if (accessDenied) return;
    const onKey = (event: KeyboardEvent) => {
      if (!shouldOpenCommandPalette(event)) return;
      event.preventDefault();
      setPaletteOpen((open) => !open);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [accessDenied]);
  const openPanel = (next: ProjectPanel) => navigate(() => {
    drawer.close();
    setPanel(next);
  });
  const closePanel = () => setPanel(null);
  const browsingServices = !accessDenied && (view === "canvas" || view === "grid");

  const scope = useMemo(() => getWorkspaceScope(projects, services, graph.edges, currentProject, environmentId),
    [projects, services, graph.edges, currentProject, environmentId]);
  // A live deletion must not remount a deployment form targeting the missing ID.
  const scopeKey = JSON.stringify([projectId, environmentId]);
  const visibleServices = scope.services;
  const [aiDialog, setAiDialog] = useState<{ id?: string; position?: Point; environmentId?: string } | null>(null);
  const [blueprint, setBlueprint] = useState<{ environmentId?: string } | null>(null);
  const openBlueprint = (environmentId?: string) => navigate(() => {
    drawer.close();
    setBlueprint({ environmentId });
  });
  const ai = useAiNodes(projects, currentProject, !accessDenied && (view === "canvas" || !!blueprint) && !aiDialog);
  const aiGraph = useMemo(() => aiCanvasGraph(ai.nodes, scope.projects, visibleServices),
    [ai.nodes, scope.projects, visibleServices]);
  const inspected = aiGraph.cards.find((card) => card.model.id === aiDialog?.id)?.model;
  if (aiDialog?.id && !inspected) setAiDialog(null);
  const canAddAi = !accessDenied && ai.canEdit && scope.projects.some((project) => project.environments.length > 0);
  const openAi = (id?: string, position?: Point, environmentId?: string) => navigate(() => {
    drawer.close();
    setAiDialog({ id, position, environmentId });
  });
  const visibleGraph = useMemo<ServiceReferenceGraph>(() => {
    if (accessDenied) return { edges: [], warnings: {} };
    if (!scope.project) return graph;
    const visibleIds = new Set(visibleServices.map((s) => s.id));
    return {
      edges: graph.edges.filter((e) => visibleIds.has(e.source) && visibleIds.has(e.target)),
      warnings: Object.fromEntries(Object.entries(graph.warnings).filter(([id]) => visibleIds.has(id))),
    };
  }, [accessDenied, graph, scope.project, visibleServices]);

  const searchParams = useSearchParams();
  const params = searchParams.toString();
  const [previousParams, setPreviousParams] = useState(params);
  const [filter, setFilter] = useState(() => readServiceFilter(searchParams));
  // Keep typing synchronous (including the caret), while accepting URL changes
  // from reloads and browser navigation. History updates use a React transition.
  if (params !== previousParams) {
    setPreviousParams(params);
    setFilter(readServiceFilter(searchParams));
  }
  const searchRef = useRef<HTMLInputElement>(null);
  const { matches, counts } = filterServices(visibleServices, filter);
  const matchingIds = new Set(matches.map((service) => service.id));
  const updateFilter = useCallback((next: ServiceFilter) => {
    setFilter(next);
    window.history.replaceState(null, "", serviceFilterUrl(window.location.href, next));
  }, []);

  useEffect(() => {
    if (!browsingServices) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      const action = serviceFilterShortcut(event, {
        editable: !!target?.closest("input, textarea, select, [role='textbox']") || !!target?.isContentEditable,
        overlayOpen: !!document.querySelector("[role='dialog'], [aria-modal='true'], [role='menu'], [role='combobox'][aria-expanded='true']"),
        searchFocused: target === searchRef.current,
      });
      if (!action) return;
      event.preventDefault();
      if (action === "focus") searchRef.current?.focus();
      else updateFilter({ ...readServiceFilter(new URLSearchParams(window.location.search)), q: "" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [updateFilter, browsingServices]);


  // Deploy progress for the checklist comes from useWorkspacePolling above.

  const navigateChecklist = (item: OnboardingItem) => {
    if (item.id === "project" || item.id === "environment") {
      openPanel("projects");
    } else if (item.serviceId) {
      const serviceId = item.serviceId;
      navigate(() => {
        setDeployment(null);
        drawer.open(serviceId, item.id === "domain" ? "domains" : item.id === "variable" ? "variables" : "overview");
      });
    } else {
      setDeployOpen(true);
    }
  };
  const [bulkSelection, setBulkSelection] = useState(emptySelection);
  const [bulkRequest, setBulkRequest] = useState<{ action: BulkAction; services: Service[] } | null>(null);
  const serviceIds = useMemo(() => visibleServices.map((service) => service.id), [visibleServices]);
  const selection = useMemo(() => reconcileSelection(bulkSelection, serviceIds), [bulkSelection, serviceIds]);
  if (selection.ids.length !== bulkSelection.ids.length || selection.anchor !== bulkSelection.anchor) {
    setBulkSelection(selection);
  }
  const selectedServices = visibleServices.filter((service) => selection.ids.includes(service.id));
  const onCanvasSelection = useCallback((ids: string[]) => {
    setBulkSelection((current) => replaceSelection(current, serviceIds, ids));
  }, [serviceIds]);
  const openService = (id: string, flowTab?: FlowTab) => navigate(() => {
    setDeployment(null);
    // Panel jumps originate outside React Flow. Select only after the dirty
    // guard accepts the jump and leave ordinary multi-selection untouched.
    if (flowTab) onCanvasSelection([id]);
    drawer.open(id, flowTab ?? "overview");
  }, drawer.service?.id === id && drawer.tab === (flowTab ?? "overview"));

  function selectCommand(target: CommandTarget) {
    if (target.kind === "shortcuts") return setShortcutsOpen(true);
    navigate(() => {
      setShortcutsOpen(false);
      setDeployOpen(false);
      setPreviewId(undefined);
      closePanel();
      if (target.kind === "platform" && target.path !== "/") {
        // Match PlatformNav, including beforeunload checks for draft editors.
        window.location.assign(target.path);
        return;
      }
      setDeployment(null);
      if (target.kind === "service") {
        if (currentProject && currentProject !== target.service.projectId) {
          setProjectId(target.service.projectId);
          setEnvironmentId(undefined);
        } else if (scope.environment) setEnvironmentId(target.service.environmentId);
        drawer.open(target.service.id, target.tab);
        return;
      }
      drawer.close();
      if (target.kind === "panel") setPanel(target.panel);
      else if (target.kind === "view") setView(target.view);
      else if (target.kind === "lifecycle") setBulkRequest({ action: target.action, services: [target.service] });
      else {
        if (target.kind === "project") {
          setProjectId(target.projectId);
          setEnvironmentId(target.environmentId);
        }
        if (view !== "grid") setView("canvas");
      }
    }, target.kind === "service" && drawer.service?.id === target.service.id && drawer.tab === target.tab);
  }

  return (
    <MotionConfig reducedMotion="user">
    <SessionExpiredBanner />
    <div className="mx-auto max-w-7xl pt-[max(5rem,env(safe-area-inset-top))] pb-[max(6rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] sm:pt-[max(2rem,env(safe-area-inset-top))] sm:pl-[max(1.5rem,env(safe-area-inset-left))] sm:pr-[max(1.5rem,env(safe-area-inset-right))]">
      <a className="sr-only focus:not-sr-only" href="#workspace-main">Skip to content</a>
      <PlatformNav path="/" navigate={navigate} />
      <header id="workspace-main" tabIndex={-1} className="mb-5 flex flex-wrap items-center gap-x-4 gap-y-3">
        <h1 className="flex items-center gap-2.5 text-xl font-semibold tracking-tight">
          <span className="rounded-lg bg-brand-soft p-2 text-violet"><Boxes aria-hidden="true" className="size-5" /></span>
          Services
        </h1>
        <div role="group" aria-label="Workspace controls" className="flex min-w-0 flex-wrap items-center gap-2 max-sm:w-full max-lg:[&_button]:min-h-10 max-lg:[&_button]:min-w-10">
          <select
            aria-label="Current project"
            disabled={accessDenied}
            value={scope.environment ? `environment:${scope.environment.environmentId}` : currentProject ?? ""}
            onChange={(e) => {
              const value = e.target.value;
              if (scope.environment?.preview && value === "preview:manage") {
                navigate(() => setPreviewId(scope.environment?.environmentId));
                return;
              }
              const environment = scope.project?.environments.find((env) => `environment:${env.environmentId}` === value);
              navigate(() => {
                setProjectId(environment ? currentProject : value || null);
                setEnvironmentId(environment?.environmentId);
                setDeployment(null);
                drawer.close();
              });
            }}
            className="min-w-28 max-w-40 rounded-lg border border-border-control bg-bg-elevated px-2 py-2 text-xs max-lg:min-h-10 max-sm:flex-1"
          >
            <option value="">All projects</option>
            {!accessDenied && favoritesFirst(projects, favorites).map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
            {!accessDenied && scope.project && scope.project.environments.length > 0 && (
              <optgroup label={`${scope.project.name} environments`}>
                {scope.project.environments.map((env) => (
                  <option key={env.environmentId} value={`environment:${env.environmentId}`}>
                    {scope.project?.name} / {env.name}{env.preview && ` · ${previewLabel(env.preview)}`}
                  </option>
                ))}
              </optgroup>
            )}
            {!accessDenied && scope.environment?.preview && <option value="preview:manage">Preview details &amp; teardown…</option>}
          </select>
          <button
            type="button"
            aria-haspopup="dialog"
            aria-expanded={panel === "projects"}
            disabled={accessDenied}
            onClick={() => openPanel("projects")}
            className={toolButton}
          >
            <FolderGit2 aria-hidden="true" className="size-3.5" /> Projects
          </button>
          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              onClick={() => void refreshWorkspace().then((fetched) => {
                // The reloaded page says why, for example that Dokploy doesn't answer.
                if (!fetched && !isSessionExpired()) window.location.reload();
              })}
              className={toolButton}
            >
              <RefreshCw className="size-3.5" /> <span className="sr-only sm:not-sr-only">Refresh</span>
            </button>
            <KeyboardShortcuts open={shortcutsOpen} setOpen={setShortcutsOpen} />
            {!accessDenied && <DeployNotifications
              key={notificationScope}
              services={services}
              projectId={currentProject}
              storageKey={`switchyard:deploy-activity:v1:${notificationScope}`}
              onViewLogs={(event) => navigate(() => {
                setDeployment(event);
                drawer.open(event.serviceId, "logs");
              })}
            />}
          </div>
        </div>
        {(!accessDenied || deployOpen) && <div role="group" aria-label="Create resources" className="flex flex-wrap items-center gap-2 sm:ml-auto max-lg:[&_button]:min-h-10">
          {view === "canvas" && canAddAi && (
            <button
              type="button"
              aria-haspopup="dialog"
              onClick={() => openAi()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-info-soft)] px-3 py-2 text-xs font-medium text-[var(--color-info)] hover:border-[var(--color-info)]"
            >
              <BrainCircuit className="size-4" aria-hidden="true" /> Add AI Node
            </button>
          )}
          <button
            type="button"
            aria-haspopup="dialog"
            aria-expanded={!!blueprint}
            disabled={accessDenied}
            onClick={() => openBlueprint()}
            className={toolButton}
          >
            <Workflow className="size-4" /> Blueprint
          </button>
          <QuickDeployMenu key={scopeKey} projects={scope.projects} onDeployed={onDeployed} onBlueprint={openBlueprint} menuOpen={deployOpen} onMenuOpenChange={setDeployOpen} />
        </div>}
        <div className="flex w-full flex-wrap items-center justify-between gap-3">
          <div role="group" aria-label="Service views" className="flex flex-wrap rounded-lg border border-border-strong p-0.5 max-sm:w-full max-[400px]:[&_svg]:hidden">
            <ViewToggle active={view === "canvas"} onClick={() => setView("canvas")}>
              <Network className="size-3.5" /> Canvas
            </ViewToggle>
            <ViewToggle active={view === "grid"} onClick={() => setView("grid")}>
              <LayoutGrid className="size-3.5" /> Grid
            </ViewToggle>
            <ViewToggle active={view === "logs"} onClick={() => setView("logs")}>
              <ScrollText className="size-3.5" /> Logs
            </ViewToggle>
            <ViewToggle active={view === "replay"} onClick={() => setView("replay")}>
              <History className="size-3.5" /> Replay
            </ViewToggle>
          </div>
          <div role="group" aria-label="Project tools" className="flex flex-wrap items-center gap-2 max-sm:grid max-sm:w-full max-sm:grid-cols-2">
            <button
              type="button"
              aria-haspopup="dialog"
              aria-expanded={panel === "activity"}
              disabled={accessDenied}
              onClick={() => openPanel("activity")}
              className={toolButton}
            >
              <Activity aria-hidden="true" className="size-3.5" /> Activity
            </button>
            <button
              type="button"
              aria-haspopup="dialog"
              aria-expanded={panel === "wires"}
              title="Wire Bus &amp; Privacy Router"
              disabled={accessDenied}
              onClick={() => openPanel("wires")}
              className={toolButton}
            >
              <Cable aria-hidden="true" className="size-3.5" /> Wire Bus
            </button>
            <button
              type="button"
              aria-haspopup="dialog"
              aria-expanded={panel === "agent"}
              disabled={accessDenied}
              onClick={() => openPanel("agent")}
              className={toolButton}
            >
              <Bot aria-hidden="true" className="size-3.5 text-violet" /> Agent Workbench
            </button>
            <ConnectAgent />
          </div>
        </div>
        {browsingServices && <div className="flex w-full flex-wrap items-center gap-3">
          <div className="relative w-full sm:w-72">
            <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-2.5 size-4 text-[var(--color-fg-subtle)]" />
            <input
              ref={searchRef}
              type="search"
              aria-label="Search services"
              aria-describedby="service-search-hint"
              aria-keyshortcuts="/ Escape"
              placeholder="Search services…"
              value={filter.q}
              onChange={(event) => updateFilter({ ...filter, q: event.target.value })}
              className="w-full rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-surface)] py-2 pl-9 pr-3 text-sm outline-none placeholder:text-[var(--color-fg-subtle)] focus:border-[var(--color-brand)] focus:ring-1 focus:ring-[var(--color-brand)]"
            />
          </div>
          <span id="service-search-hint" className="text-xs text-[var(--color-fg-subtle)]">
            / to search · Esc to clear
          </span>
          <div role="group" aria-label="Filter services by status" className="flex flex-wrap gap-1.5">
            {SERVICE_FILTERS.map(({ value, label }) => (
              <button
                key={value}
                type="button"
                aria-pressed={filter.status === value}
                onClick={() => updateFilter({ ...filter, status: value })}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1.5 text-xs font-medium transition-colors",
                  filter.status === value
                    ? "border-[var(--color-brand)] bg-[var(--color-brand-soft)] text-[var(--color-brand)]"
                    : "border-[var(--color-border-strong)] text-[var(--color-fg-muted)] hover:bg-[var(--color-surface)] hover:text-[var(--color-fg)]"
                )}
              >
                {label} <span className="tabular-nums">{counts[value]}</span>
              </button>
            ))}
          </div>
          <span role="status" className="text-xs text-[var(--color-fg-muted)]">
            {matches.length} of {visibleServices.length} services
          </span>
        </div>}
      </header>

      {browsingServices && selection.ids.length > 0 && (
        <div role="region" aria-label="Bulk service actions" className="sticky top-2 z-20 mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] p-3 shadow-lg">
          <span className="mr-auto text-sm font-medium">{selection.ids.length} selected</span>
          {(Object.keys(BULK_ACTION_LABELS) as BulkAction[]).map((action) => (
            <button
              key={action}
              type="button"
              disabled={bulkRequest !== null}
              onClick={() => setBulkRequest({ action, services: selectedServices })}
              className="rounded-lg border border-[var(--color-border-strong)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--color-surface-hover)] disabled:opacity-40"
            >
              {BULK_ACTION_LABELS[action]}
            </button>
          ))}
          <button type="button" disabled={bulkRequest !== null} onClick={() => setBulkSelection(emptySelection)} className="px-2 py-1.5 text-xs text-[var(--color-fg-muted)] hover:text-[var(--color-fg)] disabled:opacity-40">
            Clear selection
          </button>
        </div>
      )}

      <div className="relative">
        {!accessDenied && view === "canvas" && ai.issue && (
          <p role="status" className="mb-2 text-xs text-[var(--color-warn)]">{ai.issue}</p>
        )}
        {browsingServices && visibleServices.length > 0 && matches.length === 0 && (
          <div className={cn(
            "flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-[var(--color-border-strong)] bg-[var(--color-surface)] p-5",
            view === "canvas" ? "absolute inset-x-4 top-1/2 z-10 -translate-y-1/2" : "mb-4"
          )}>
            <div>
              <h2 className="text-sm font-medium">No services match your filters</h2>
              <p className="mt-1 text-xs text-[var(--color-fg-muted)]">Try another search or status.</p>
            </div>
            <button
              type="button"
              onClick={() => updateFilter({ q: "", status: "all" })}
              className="rounded-lg bg-[var(--color-brand-soft)] px-3 py-2 text-xs font-medium text-[var(--color-brand)] hover:bg-[var(--color-surface-hover)]"
            >
              Clear filters
            </button>
          </div>
        )}

        {view === "replay" ? (
          <PanelErrorBoundary key={scopeKey}>
            <ReplayView projects={accessDenied ? [] : scope.projects} services={accessDenied ? [] : visibleServices}
              graph={visibleGraph} accessDenied={accessDenied}
              onOpen={(id, tab) => navigate(() => {
                setDeployment(null);
                drawer.open(id, tab);
              })} />
          </PanelErrorBoundary>
        ) : accessDenied ? (
          <p role="alert" className="sy-card text-sm">Workspace access could not be verified. Refresh or sign in again.</p>
        ) : view === "logs" ? (
          <ProjectLogs key={scopeKey} projects={projects} selectedProjectId={currentProject} selectedEnvironmentId={scope.environment?.environmentId} />
        ) : scope.services.length === 0 && (view !== "canvas" || !aiGraph.cards.length) ? (
          <EmptyState key={scopeKey} projects={scope.projects} projectName={scope.project?.name} onDeployed={onDeployed} />
        ) : view === "canvas" ? (
          <PanelErrorBoundary>
            <FlowCanvas
              key={scopeKey}
              services={visibleServices} allServices={services} graph={visibleGraph} matchingIds={matchingIds}
              projects={scope.projects} onDeployed={onDeployed} onSelect={(s, tab) => openService(s.id, tab)}
              selectedIds={selection.ids} onSelectionChange={onCanvasSelection}
              selectionDisabled={bulkRequest !== null} onDuplicate={setDuplicateSource}
              aiGraph={aiGraph} allAiNodes={ai.nodes} onSelectAi={openAi}
              onBlueprint={openBlueprint}
              onAddAi={canAddAi ? (position, environmentId) => openAi(undefined, position, environmentId) : undefined}
              onMoveAi={ai.canEdit ? ai.move : undefined}
            />
          </PanelErrorBoundary>
        ) : (
          <>
          {matches.length > 0 && <p className="mb-3 text-xs text-[var(--color-fg-subtle)]">Select services with the checkboxes. Shift-click to select a range.</p>}
          <motion.div layout className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <AnimatePresence mode="popLayout">
              {matches.map((s) => (
                <ServiceCard
                  key={`${s.kind}:${s.id}`}
                  service={s}
                  onOpen={() => openService(s.id)}
                  selected={selection.ids.includes(s.id)}
                  selectionDisabled={bulkRequest !== null}
                  onToggleSelection={(shift) => setBulkSelection((current) => toggleSelection(current, matches.map((match) => match.id), s.id, shift))}
                />
              ))}
            </AnimatePresence>
          </motion.div>
          </>
        )}
      </div>

      {!accessDenied && view !== "replay" && <GettingStarted key={userId} projects={projects} services={services} userId={userId} onNavigate={navigateChecklist} />}
      {aiDialog && (!aiDialog.id || inspected) && (
        <AiNodeDialog
          node={inspected ?? null}
          projects={scope.projects}
          services={visibleServices}
          position={aiDialog.position}
          initialEnvironmentId={aiDialog.environmentId}
          canEdit={ai.canEdit}
          onClose={() => setAiDialog(null)}
          onChange={(node) => {
            const id = node?.id ?? aiDialog.id;
            if (id) ai.change(id, node);
            setAiDialog(node ? { id: node.id } : null);
          }}
          onWired={() => void refreshWorkspace()}
        />
      )}
      {blueprint && (
        <BlueprintDialog
          projects={scope.projects} initialEnvironmentId={blueprint.environmentId}
          aiNodes={ai.canEdit ? ai.nodes : []} onClose={() => setBlueprint(null)}
        />
      )}
      {bulkRequest && <BulkActionDialog {...bulkRequest} onClose={() => setBulkRequest(null)} />}
      <ServiceDrawer deploymentId={deployment?.serviceId === drawer.service?.id ? deployment?.deploymentId : undefined} services={services} onSelectService={openService} service={drawer.service} tab={drawer.tab} sessionKey={drawer.scope} onTabChange={drawer.selectTab} onClose={drawer.close} onDuplicate={setDuplicateSource} />
      {duplicateSource && (
        <DuplicateServiceDialog
          key={`${duplicateSource.kind}:${duplicateSource.id}`}
          service={duplicateSource}
          projects={projects}
          services={services}
          onClose={() => setDuplicateSource(null)}
          onOpen={(id) => {
            setDuplicateSource(null);
            onDeployed(id);
          }}
        />
      )}
      {drawer.notFound && (
        <div role="status" className="fixed bottom-5 left-1/2 z-[60] -translate-x-1/2 rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] px-4 py-2 text-sm shadow-lg">
          Service not found
        </div>
      )}
      {!accessDenied && <ProjectsPanel
        open={panel === "projects"} onClose={closePanel} projects={projects} services={services}
        favorites={favorites} onToggleFavorite={pins.toggle}
        selectedProjectId={activeProjectId ?? currentProject ?? selectedProjectId}
      />}
      {!accessDenied && scope.project && scope.environment?.preview && previewId === scope.environment.environmentId && (
        <EnvironmentPreviewDialog
          projectId={scope.project.projectId} environmentId={scope.environment.environmentId}
          name={scope.environment.name} preview={scope.environment.preview} services={scope.services}
          onClose={() => setPreviewId(undefined)}
        />
      )}
      {!accessDenied && paletteOpen && <CommandPalette
        projects={projects} services={services} favorites={favorites}
        selected={drawer.service ?? (selectedServices.length === 1 ? selectedServices[0] : null)}
        onSelect={selectCommand} onClose={() => setPaletteOpen(false)}
      />}
      {panel === "agent" && (
        <AgentWorkbench projects={projects} services={services} selectedProjectId={currentProject} onClose={closePanel} />
      )}
      {panel === "wires" && (
        <WireBusInspector {...inspectorScope(projects, currentProject)} onClose={closePanel} />
      )}
      {panel === "activity" && (
        <ActivityPanel
          projects={projects}
          onClose={closePanel}
          onSelect={(entry) => navigate(() => {
            closePanel();
            setDeployment(null);
            drawer.open(entry.serviceId, "deployments");
            void refreshWorkspace();
          })}
        />
      )}
    </div>
    </MotionConfig>
  );
}

function ViewToggle({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "inline-flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors max-lg:min-h-10 max-sm:flex-1",
        active
          ? "bg-[var(--color-surface-hover)] text-[var(--color-fg)]"
          : "text-[var(--color-fg-muted)] hover:text-[var(--color-fg)]"
      )}
    >
      {children}
    </button>
  );
}

function EmptyState({
  projects,
  projectName,
  onDeployed,
}: {
  projects: ProjectNode[];
  projectName?: string;
  onDeployed: (id: string) => void;
}) {
  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      className="min-w-0 rounded-2xl border border-dashed border-[var(--color-border-strong)] px-5 py-10 text-center sm:px-10 sm:py-14"
    >
      <div className="mx-auto flex size-14 items-center justify-center rounded-2xl bg-[var(--color-brand-soft)] text-[var(--color-brand)]">
        <Boxes className="size-7" />
      </div>
      <h2 className="mt-4 text-lg font-semibold">{projectName ? `${projectName} is ready for its first service` : "Bring your first project to life"}</h2>
      <p className="mx-auto mb-7 mt-2 w-full max-w-md text-sm text-[var(--color-fg-muted)]">
        Start with your code, a container image, or a database. We&apos;ll help you get it running.
      </p>
      <QuickDeployMenu variant="cards" projects={projects} onDeployed={onDeployed} />
    </motion.div>
  );
}
