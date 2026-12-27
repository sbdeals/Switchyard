"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import type { ServiceReferenceGraph } from "@/lib/service-references";
import type { FlowTab } from "@/lib/canvas-flow";
import { Activity, Bot, Boxes, BrainCircuit, Cable, History, RefreshCw, Network, LayoutGrid, FolderGit2, Search, ScrollText, Workflow } from "lucide-react";
import dynamic from "next/dynamic";
import { useSearchParams } from "next/navigation";
import type { Service, ProjectNode } from "@/lib/dokploy";
import { ServiceCard } from "@/components/ServiceCard";
import { BulkActionDialog } from "@/components/BulkActionDialog";
import { QuickDeployMenu, type DeployCommand } from "@/components/QuickDeployMenu";
import { BlueprintDialog } from "@/components/BlueprintDialog";
import { ProjectsPanel } from "@/components/ProjectsPanel";
import { ActivityPanel } from "@/components/ActivityPanel";
import { AgentWorkbench } from "@/components/agent-runtime/AgentWorkbench";
import { inspectorScope, WireBusInspector } from "@/components/wire-bus/WireBusInspector";
import { useServiceWires } from "@/components/wire-bus/use-service-wires";
import { FlowCanvas, type CanvasCommand } from "@/components/canvas/FlowCanvas";
import { aiCanvasGraph } from "@/components/canvas/AiModelNode";
import { AiNodeDialog } from "@/components/AiNodeDialog";
import { useAiNodes } from "@/components/use-ai-nodes";
import type { Point } from "@/lib/canvas-layout";
import { ServiceDrawer } from "@/components/service/ServiceDrawer";
import { DuplicateServiceDialog } from "@/components/service/DuplicateServiceDialog";
import { PanelErrorBoundary } from "@/components/PanelErrorBoundary";
import { GettingStarted } from "@/components/GettingStarted";
import type { AiPlan } from "@/lib/ai-nodes/catalog";
import { glide } from "@/lib/motion";
import type { Command } from "@/components/platform/CommandPalette";
import { useDensity } from "@/components/platform/Density";
import { ProjectDestination, WorkspaceHandoff } from "@/components/platform/WorkspaceHandoff";
import {
  projectTargets, serviceCommands, workspaceTools,
  type ProjectTarget, type ProjectTool, type WorkspaceTool,
} from "@/lib/platform/commands";
import { PlatformNav, visitPlatform } from "@/components/platform/PlatformNav";
import { getWorkspaceScope, type OnboardingItem } from "@/lib/onboarding";
import { KeyboardShortcuts } from "@/components/KeyboardShortcuts";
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

const AgentView = dynamic(() => import("./agent-runtime/AgentView").then(lazy => lazy.AgentView), {
  loading: () => <p role="status" className="text-sm text-fg-muted">Opening Agent…</p>,
});

type View = "canvas" | "grid" | "agent" | "logs" | "replay";
type ProjectPanel = "projects" | "agent" | "wires" | "router" | "activity";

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
  const { mode } = useDensity();
  const simple = mode === "simple";
  const [view, setView] = useState<View>("canvas");
  const [duplicateSource, setDuplicateSource] = useState<Service | null>(null);
  const [panel, setPanel] = useState<ProjectPanel | null>(null);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [deployOpen, setDeployOpen] = useState(false);
  const [deployCommand, setDeployCommand] = useState<DeployCommand>();
  const [canvasCommand, setCanvasCommand] = useState<CanvasCommand>();
  const [canUndo, setCanUndo] = useState(false);
  const [launch, setLaunch] = useState<{ id: "shortcuts" | "connect" | "notifications"; nonce: number }>();
  const [destination, setDestination] = useState<ProjectTool>();
  const [projectTarget, setProjectTarget] = useState<ProjectTarget>();
  const [forceGuide, setForceGuide] = useState(false);
  const [aiSetup, setAiSetup] = useState<{ plan?: AiPlan }>();
  const sequence = useRef(0);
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
  if (accessDenied && view === "agent") setView("canvas");
  if (accessDenied && projectTarget) setProjectTarget(undefined);
  if (accessDenied && destination) setDestination(undefined);
  if (accessDenied && launch) setLaunch(undefined);
  if (accessDenied && aiSetup) setAiSetup(undefined);
  const openPanel = (next: ProjectPanel) => navigate(() => {
    drawer.close();
    setPanel(next);
  });
  const closePanel = () => {
    setPanel(null);
    setProjectTarget(undefined);
  };
  const browsingServices = !accessDenied && (view === "canvas" || view === "grid");

  const scope = useMemo(() => getWorkspaceScope(projects, services, graph.edges, currentProject), [projects, services, graph.edges, currentProject]);
  const visibleServices = scope.services;
  const [aiDialog, setAiDialog] = useState<{ id?: string; position?: Point; environmentId?: string; plan?: AiPlan } | null>(null);
  const [blueprint, setBlueprint] = useState<{ environmentId?: string } | null>(null);
  const openBlueprint = (environmentId?: string) => navigate(() => {
    drawer.close();
    setBlueprint({ environmentId });
  });
  const overview = !accessDenied && drawer.tab === "overview" ? drawer.service : null;
  const wires = useServiceWires(overview, projects);
  const probeModels = !accessDenied && (view === "canvas" || !!blueprint) && !aiDialog;
  const ai = useAiNodes(projects, currentProject, probeModels || !!overview, probeModels);
  const aiGraph = useMemo(() => aiCanvasGraph(ai.nodes, scope.projects, visibleServices),
    [ai.nodes, scope.projects, visibleServices]);
  const inspected = aiGraph.cards.find((card) => card.model.id === aiDialog?.id)?.model;
  if (aiDialog?.id && !inspected) setAiDialog(null);
  const hasEnvironment = scope.projects.some((project) => project.environments.length > 0);
  const canAddAi = !accessDenied && ai.canEdit && hasEnvironment;
  const openAi = (id?: string, position?: Point, environmentId?: string, plan?: AiPlan) => navigate(() => {
    drawer.close();
    setAiSetup(undefined);
    setAiDialog({ id, position, environmentId, plan });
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

  const hasCanvas = visibleServices.length > 0 || aiGraph.cards.length > 0;
  const empty = browsingServices && !visibleServices.length && (view !== "canvas" || !aiGraph.cards.length);
  if (canvasCommand && (accessDenied || view !== "canvas" || !hasCanvas)) setCanvasCommand(undefined);
  const refresh = () => void refreshWorkspace().then((fetched) => {
    if (!fetched && !isSessionExpired()) window.location.reload();
  });
  const chooseProject = (target?: ProjectTarget) => {
    setDestination(undefined);
    setProjectTarget(target);
    setPanel("projects");
  };

  // Only dispatch a command after the guard has accepted the change. The
  // existing panels still own access checks, validation and confirmations.
  function runTool(tool: WorkspaceTool | "tidy" | "undo", plan?: AiPlan) {
    if (accessDenied) return;
    navigate(() => {
      if (drawer.service) drawer.close();
      const nonce = ++sequence.current;
      switch (tool) {
        case "canvas": case "grid": case "agent": case "logs": case "replay":
          setPanel(null);
          setView(tool);
          return;
        case "projects": case "wires": case "router": case "activity":
          setPanel(tool);
          return;
        case "variables": case "compare": case "project-settings": case "duplicate-environment": {
          const targets = projectTargets(scope.projects, tool);
          if (targets.length === 1) chooseProject(targets[0].target);
          else setDestination(tool);
          return;
        }
        case "blueprint":
          setBlueprint({});
          return;
        case "deploy": case "github": case "git": case "templates": case "image": case "compose": case "database":
          setDeployCommand(tool === "deploy" ? undefined : { id: tool, nonce });
          setDeployOpen(true);
          return;
        case "ai":
          setView("canvas");
          if (canAddAi) {
            setAiSetup(undefined);
            setAiDialog({ plan });
          } else setAiSetup({ plan });
          return;
        case "shortcuts": case "notifications": case "connect":
          setLaunch({ id: tool, nonce });
          return;
        case "guide":
          setView("canvas");
          setForceGuide(true);
          return;
        case "fit": case "flowprint": case "tidy": case "undo": case "canvas-create":
          setView("canvas");
          if (hasCanvas) setCanvasCommand({ id: tool, nonce });
          else if (tool === "canvas-create") setDeployOpen(true);
          else setForceGuide(true);
          return;
        case "search":
          if (!visibleServices.length) {
            setView("canvas");
            setForceGuide(true);
            return;
          }
          if (!browsingServices) setView("canvas");
          requestAnimationFrame(() => searchRef.current?.focus());
          return;
      }
    });
  }
  // Build the per-service tab index only while the palette is open.
  function commands(): Command[] {
    const items: Command[] = workspaceTools.map(([id, label, hint]) => ({
      id, label, hint, keywords: id, group: "Workspace", run: () => runTool(id),
      disabledReason: accessDenied ? "Refresh to check workspace access."
        : id === "search" && !visibleServices.length ? "Add an app or database to search."
        : (id === "fit" || id === "flowprint") && !hasCanvas ? "Add an app or AI model first." : undefined,
    }));
    items.push({ id: "refresh", group: "Workspace", label: "Refresh workspace", run: refresh });
    if (!accessDenied) {
      const canvasTools: Command[] = [
        { id: "tidy", label: "Tidy up canvas", group: "Canvas", run: () => runTool("tidy"),
          disabledReason: hasCanvas ? undefined : "Add an app or AI model first." },
        { id: "undo", label: "Undo tidy up", group: "Canvas", run: () => runTool("undo"),
          disabledReason: canUndo && view === "canvas" ? undefined : "Available just after tidying." },
      ];
      items.push(...canvasTools, ...aiGraph.cards.map(({ model }) => ({
        id: "ai:" + model.id, label: model.name, hint: "Inspect connection, health and wiring",
        group: "AI nodes", keywords: "model probe edit remove", run: () => openAi(model.id),
      })));
      if (selectedServices.length) {
        for (const action of Object.keys(BULK_ACTION_LABELS) as BulkAction[]) {
          items.push({ id: "bulk:" + action, group: "Selection",
            label: BULK_ACTION_LABELS[action] + " selected services", hint: "Review bulk action",
            run: () => navigate(() => {
              if (drawer.service) drawer.close();
              setBulkRequest({ action, services: selectedServices });
            }),
          });
        }
        items.push({ id: "clear", group: "Selection", label: "Clear selection", run: () => setBulkSelection(emptySelection) });
      }
      items.push(...serviceCommands(visibleServices, (service, tab) => {
        if (tab === "duplicate") navigate(() => {
          if (drawer.service) drawer.close();
          setDuplicateSource(service);
        });
        else navigate(() => {
          setDeployment(null);
          drawer.open(service.id, tab);
        }, drawer.service?.id === service.id && drawer.tab === tab);
      }));
    }
    return items;
  }

  return (
    <>
    <SessionExpiredBanner />
    <div className="mx-auto max-w-7xl pt-[max(5rem,env(safe-area-inset-top))] pb-[max(6rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] sm:pt-[max(1rem,env(safe-area-inset-top))] sm:pl-[max(1.5rem,env(safe-area-inset-left))] sm:pr-[max(1.5rem,env(safe-area-inset-right))]">
      <a className="sr-only focus:not-sr-only" href="#workspace-main">Skip to content</a>
      <PlatformNav path="/" navigate={navigate} workspaceCommands={commands} />
      {!accessDenied && <WorkspaceHandoff onOpen={runTool} waitForModels={!!projects.length && !ai.ready} />}
      <header id="workspace-main" tabIndex={-1} className="mb-5 flex flex-wrap items-center gap-x-4 gap-y-3">
        <h1 className={cn("flex items-center gap-2.5 text-xl font-semibold tracking-tight", view === "agent" && "max-sm:sr-only")}>
          <span className="rounded-lg bg-brand-soft p-2 text-violet"><Boxes aria-hidden="true" className="size-5" /></span>
          {simple ? "Workspace" : "Services"}
        </h1>
        <div role="group" aria-label="Workspace controls" className={cn("flex min-w-0 flex-wrap items-center gap-2 max-sm:w-full max-lg:[&_button]:min-h-10 max-lg:[&_button]:min-w-10", simple && "max-sm:order-1", view === "agent" && !launch && "max-sm:hidden")}>
          <select
            aria-label="Current project"
            hidden={view === "agent"}
            disabled={accessDenied}
            value={currentProject ?? ""}
            onChange={(e) => {
              const nextProject = e.target.value || null;
              navigate(() => {
                setProjectId(nextProject);
                setDeployCommand(undefined);
                setCanvasCommand(undefined);
                setDeployment(null);
                drawer.close();
              });
            }}
            className="min-w-28 max-w-40 rounded-lg border border-border-control bg-bg-elevated px-2 py-2 text-xs max-lg:min-h-10 max-sm:flex-1 max-[370px]:min-w-24"
          >
            <option value="">All projects</option>
            {!accessDenied && projects.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
          </select>
          <button
            type="button"
            aria-haspopup="dialog"
            aria-expanded={panel === "projects"}
            disabled={accessDenied}
            onClick={() => openPanel("projects")}
            className={cn(toolButton, simple && "max-[370px]:px-2 max-[370px]:[&_svg]:hidden")}
          >
            <FolderGit2 aria-hidden="true" className="size-3.5" /> Projects
          </button>
          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              onClick={refresh}
              title="Refresh workspace"
              className={toolButton}
            >
              <RefreshCw className="size-3.5" /> <span className={simple ? "sr-only" : "sr-only sm:not-sr-only"}>Refresh</span>
            </button>
            <KeyboardShortcuts simple={simple} launch={launch?.id === "shortcuts" ? launch.nonce : 0} />
            {!accessDenied && <DeployNotifications
              key={notificationScope}
              launch={launch?.id === "notifications" ? launch.nonce : 0}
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
        {((!accessDenied && view !== "agent") || deployOpen) && <div role="group" aria-label="Create resources" className="ml-auto flex flex-wrap items-center gap-2 max-lg:[&_button]:min-h-10">
          {!simple && view === "canvas" && canAddAi && (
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
            hidden={simple}
            aria-expanded={!!blueprint}
            disabled={accessDenied}
            onClick={() => openBlueprint()}
            className={toolButton}
          >
            <Workflow className="size-4" /> Blueprint
          </button>
          <QuickDeployMenu key={scope.project?.projectId ?? "all"} projects={scope.projects} onDeployed={onDeployed}
            simple={simple} command={deployCommand} onBlueprint={openBlueprint}
            onAddAi={canAddAi ? (environmentId) => openAi(undefined, undefined, environmentId) : undefined}
            menuOpen={deployOpen} onMenuOpenChange={(open) => {
              setDeployOpen(open);
              if (!open) setDeployCommand(undefined);
            }} />
        </div>}
        <div className={simple ? "max-sm:order-2 max-sm:w-full sm:contents" : "sy-overlay flex w-full flex-wrap items-center justify-between gap-3"}>
          <div role="group" aria-label="Service views" className="flex flex-wrap rounded-lg border border-border-strong p-0.5 max-sm:w-full max-[400px]:[&_svg]:hidden">
            <ViewToggle active={view === "canvas"} onClick={() => runTool("canvas")}>
              <Network className="size-3.5" /> Canvas
            </ViewToggle>
            <ViewToggle active={view === "grid"} onClick={() => runTool("grid")}>
              <LayoutGrid className="size-3.5" /> Grid
            </ViewToggle>
            <ViewToggle active={view === "agent"} onClick={() => runTool("agent")}>
              <Bot aria-hidden className="size-3.5" /> Agent
            </ViewToggle>
            <ViewToggle hidden={simple && view !== "logs"} active={view === "logs"} onClick={() => runTool("logs")}>
              <ScrollText className="size-3.5" /> Logs
            </ViewToggle>
            <ViewToggle hidden={simple && view !== "replay"} active={view === "replay"} onClick={() => runTool("replay")}>
              <History className="size-3.5" /> Replay
            </ViewToggle>
          </div>
          <div role="group" aria-label="Project tools" hidden={view === "agent" && launch?.id !== "connect"} className={simple ? "contents" : "flex flex-wrap items-center gap-2 max-sm:grid max-sm:w-full max-sm:grid-cols-2"}>
            <button
              type="button"
              aria-haspopup="dialog"
              hidden={simple}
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
              hidden={simple}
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
              hidden={simple || view === "agent"}
              aria-expanded={panel === "agent"}
              disabled={accessDenied}
              onClick={() => openPanel("agent")}
              className={toolButton}
            >
              <Bot aria-hidden="true" className="size-3.5 text-violet" /> Agent Workbench
            </button>
            <ConnectAgent projects={accessDenied ? [] : scope.projects} simple={simple} launch={launch?.id === "connect" ? launch.nonce : 0} />
          </div>
        </div>
        {browsingServices && <div hidden={simple && empty && !filter.q && filter.status === "all"}
          className={cn("flex flex-wrap items-center gap-3", simple ? "grow max-sm:order-3 max-sm:w-full" : "w-full")}>
          <div className={cn("relative", simple ? "min-w-32 flex-1" : "w-full sm:w-72")}>
            <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-2.5 size-4 text-[var(--color-fg-subtle)]" />
            <input
              ref={searchRef}
              type="search"
              aria-label="Search services"
              aria-describedby="service-search-hint"
              aria-keyshortcuts="/ Escape"
              placeholder={simple ? "Find an app…" : "Search services…"}
              value={filter.q}
              onChange={(event) => updateFilter({ ...filter, q: event.target.value })}
              className="w-full rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-surface)] py-2 pl-9 pr-3 text-sm outline-none placeholder:text-[var(--color-fg-subtle)] focus:border-[var(--color-brand)] focus:ring-1 focus:ring-[var(--color-brand)]"
            />
          </div>
          <span id="service-search-hint" className={simple ? "sr-only" : "text-xs text-fg-subtle"}>
            / to search · Esc to clear
          </span>
          {simple && <select aria-label="Filter services by status" value={filter.status}
            className="min-h-10 rounded-lg border border-border-strong bg-surface px-3 text-sm text-fg-muted"
            onChange={event => {
              const status = SERVICE_FILTERS.find(item => item.value === event.target.value)?.value;
              if (status) updateFilter({ ...filter, status });
            }}>
            {SERVICE_FILTERS.map(({ value, label }) => <option key={value} value={value}>
              {value === "all" ? "All statuses" : label} ({counts[value]})
            </option>)}
          </select>}
          <div hidden={simple} role="group" aria-label="Filter services by status" className="flex flex-wrap gap-1.5">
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
          <span role="status" className={simple ? "sr-only" : "text-xs text-fg-muted"}>
            {matches.length} of {visibleServices.length} services
          </span>
        </div>}
      </header>

      {aiSetup && !accessDenied && (
        <div className="sy-card mb-4 flex flex-wrap items-center gap-3" role="status">
          <p className="mr-auto text-sm">{!hasEnvironment ? "Choose a project with an environment to connect AI."
            : canAddAi ? "Your AI plan is ready for review." : "Check your connection or ask an administrator for AI setup access."}</p>
          {!hasEnvironment && <button className="sy-button" onClick={() => openPanel("projects")}>Manage projects</button>}
          {canAddAi && <button className="sy-primary" onClick={() => openAi(undefined, undefined, undefined, aiSetup.plan)}>Review AI setup</button>}
          <button className="sy-button" onClick={() => setAiSetup(undefined)}>Dismiss</button>
        </div>
      )}
      {!accessDenied && view !== "agent" && (empty || forceGuide) && (
        <GettingStarted key={userId} projects={projects} services={services} userId={userId} onNavigate={navigateChecklist}
          canAddAi={canAddAi} hasEnvironment={hasEnvironment} forceGuide={forceGuide} onDismiss={() => setForceGuide(false)}
          onLaunch={(goal, plan) => {
            if (goal === "workflow") visitPlatform("/workflows", navigate);
            else runTool(goal === "ai" ? "ai" : "templates", plan);
          }} />
      )}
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
          <PanelErrorBoundary key={JSON.stringify([userId, currentProject])}>
            <ReplayView projects={accessDenied ? [] : scope.projects} services={accessDenied ? [] : visibleServices}
              graph={visibleGraph} accessDenied={accessDenied}
              onOpen={(id, tab) => navigate(() => {
                setDeployment(null);
                drawer.open(id, tab);
              })} />
          </PanelErrorBoundary>
        ) : accessDenied ? (
          <p role="alert" className="sy-card text-sm">Workspace access could not be verified. Refresh or sign in again.</p>
        ) : view === "agent" ? (
          <PanelErrorBoundary key={JSON.stringify([userId, currentProject])}>
            <AgentView projects={projects} services={services} selectedProjectId={currentProject} />
          </PanelErrorBoundary>
        ) : view === "logs" ? (
          <ProjectLogs key={currentProject ?? "all"} projects={projects} selectedProjectId={currentProject} />
        ) : empty ? (
          <EmptyState simple={simple} key={scope.project?.projectId ?? "all"} projects={scope.projects} projectName={scope.project?.name} onDeployed={onDeployed} />
        ) : view === "canvas" ? (
          <PanelErrorBoundary>
            <FlowCanvas
              key={scope.project?.projectId ?? "all"}
              command={canvasCommand} onUndoAvailable={setCanUndo}
              onCommandHandled={nonce => setCanvasCommand(current => current?.nonce === nonce ? undefined : current)}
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

      {!accessDenied && !empty && !forceGuide && view !== "replay" && view !== "agent" && (
        <GettingStarted key={userId} projects={projects} services={services} userId={userId} onNavigate={navigateChecklist} />
      )}
      {aiDialog && (!aiDialog.id || inspected) && (
        <AiNodeDialog
          node={inspected ?? null}
          projects={scope.projects}
          services={visibleServices}
          position={aiDialog.position}
          initialEnvironmentId={aiDialog.environmentId}
          initialPlan={aiDialog.plan}
          canEdit={!accessDenied && ai.canEdit}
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
          aiNodes={!accessDenied && ai.canEdit ? ai.nodes : []} onClose={() => setBlueprint(null)}
        />
      )}
      {bulkRequest && <BulkActionDialog {...bulkRequest} onClose={() => setBulkRequest(null)} />}
      <ServiceDrawer
        deploymentId={deployment?.serviceId === drawer.service?.id ? deployment?.deploymentId : undefined}
        services={services} service={drawer.service} tab={drawer.tab} sessionKey={drawer.scope}
        graph={accessDenied ? undefined : graph} aiNodes={accessDenied ? [] : ai.nodes} wires={wires}
        onSelectService={openService} onTabChange={drawer.selectTab} onClose={drawer.close} onDuplicate={setDuplicateSource}
      />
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
      {!accessDenied && destination && (
        <ProjectDestination tool={destination} projects={scope.projects} onSelect={chooseProject} onClose={() => setDestination(undefined)} />
      )}
      {!accessDenied && <ProjectsPanel key={JSON.stringify(projectTarget)} initialTarget={projectTarget} open={panel === "projects"} onClose={closePanel} projects={projects} services={services} selectedProjectId={activeProjectId ?? currentProject ?? selectedProjectId} />}
      {panel === "agent" && (
        <AgentWorkbench projects={projects} services={services} selectedProjectId={currentProject} onClose={closePanel} />
      )}
      {(panel === "wires" || panel === "router") && (
        <WireBusInspector initialPreview={panel === "router"} {...inspectorScope(projects, currentProject)} onClose={closePanel} />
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
    </>
  );
}

function ViewToggle({
  hidden,
  active,
  onClick,
  children,
}: {
  hidden?: boolean;
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      hidden={hidden}
      aria-pressed={active}
      className={cn(
        "relative isolate inline-flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors max-lg:min-h-10 max-sm:flex-1",
        active
          ? "text-fg"
          : "text-[var(--color-fg-muted)] hover:text-[var(--color-fg)]"
      )}
    >
      {active && <motion.span aria-hidden layoutId="workspace-view" transition={glide}
        className="absolute inset-0 -z-10 rounded-md bg-surface-hover" />}
      {children}
    </button>
  );
}

function EmptyState({
  simple,
  projects,
  projectName,
  onDeployed,
}: {
  projects: ProjectNode[];
  simple: boolean;
  projectName?: string;
  onDeployed: (id: string) => void;
}) {
  return (
    <details open={!simple} className="rounded-xl border border-dashed border-border-strong px-5 text-center">
      <summary className="cursor-pointer py-4 text-left text-sm font-medium text-fg-muted hover:text-fg">Advanced · Start directly from code, an image or a database</summary>
      <div className="pb-6">
      <div className="mx-auto flex size-14 items-center justify-center rounded-2xl bg-[var(--color-brand-soft)] text-[var(--color-brand)]">
        <Boxes className="size-7" />
      </div>
      <h2 className="mt-4 text-lg font-semibold">{projectName ? `${projectName} is ready for its first service` : "Bring your first project to life"}</h2>
      <p className="mx-auto mb-7 mt-2 w-full max-w-md text-sm text-[var(--color-fg-muted)]">
        Start with your code, a container image, or a database. We&apos;ll help you get it running.
      </p>
      <QuickDeployMenu variant="cards" projects={projects} onDeployed={onDeployed} />
      </div>
    </details>
  );
}
