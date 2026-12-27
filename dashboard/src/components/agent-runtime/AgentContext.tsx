import { Box, ChevronDown, Database, Layers, RefreshCw } from "lucide-react";
import type { ProjectNode } from "@/lib/dokploy";
import type { ServiceContextNode, UnifiedContextSnapshot } from "@/lib/context-graph/types";
import type { TurnRequest } from "@/lib/agent-runtime/types";

export interface ScopeControls {
  projects: ProjectNode[];
  project?: ProjectNode;
  environmentId: string;
  disabled?: boolean;
  onChange: (projectId: string, environmentId: string) => void;
}

export function ProjectScope({ projects, project, environmentId, onChange, disabled }: ScopeControls) {
  const field = "min-h-10 w-full appearance-none truncate rounded-lg bg-transparent px-2 pr-7 hover:bg-surface-hover disabled:opacity-60";
  const chevron = "pointer-events-none absolute right-2 top-1/2 size-3.5 -translate-y-1/2 text-fg-muted";
  return (
    <div className="-mx-2">
      <div className="relative">
        <select aria-label="Agent project" disabled={disabled} value={project?.projectId ?? ""}
          onChange={event => onChange(event.target.value, "")}
          className={field + " font-semibold tracking-tight"} title={project?.name}>
          {!project && <option value="">Choose project</option>}
          {projects.map(item => <option key={item.projectId} value={item.projectId}>{item.name}</option>)}
        </select>
        <ChevronDown aria-hidden className={chevron} />
      </div>
      {project && (
        <div className="relative">
          <select aria-label="Agent environment" disabled={disabled} value={environmentId}
            onChange={event => onChange(project.projectId, event.target.value)}
            className={field + " text-sm text-fg-muted"}>
            <option value="">All environments</option>
            {project.environments.map(env => <option key={env.environmentId} value={env.environmentId}>{env.name}</option>)}
          </select>
          <ChevronDown aria-hidden className={chevron} />
        </div>
      )}
    </div>
  );
}

const states = {
  "not-running": ["Stopped", "text-warn"],
  degraded: ["Degraded", "text-warn"],
  checking: ["Checking", "text-fg-muted"],
  running: ["Running", "text-ok"],
  unavailable: ["Unknown", "text-fg-muted"],
} as const;

const deploymentStatus = {
  done: "Completed", error: "Failed", running: "In progress", idle: "Idle", cancelled: "Cancelled", unknown: "Unknown",
};

const failed = (service: ServiceContextNode) => service.status === "error" || service.deployments[0]?.status === "error";
const flagged = (service: ServiceContextNode) => failed(service) || service.health === "degraded" || service.health === "not-running";
const dot = <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-current ring-4 ring-current/10" />;

function lastDeployment(services: ServiceContextNode[]) {
  // The context graph sorts each service's deployments newest first.
  return services.flatMap(service => {
    const item = service.deployments[0];
    const date = item?.startedAt ?? item?.createdAt;
    return date && Number.isFinite(Date.parse(date)) ? [{ service, date, status: item.status }] : [];
  }).sort((a, b) => Date.parse(b.date) - Date.parse(a.date))[0];
}

export function AgentContext({ scope, graph, environmentLabel, refresh }: {
  scope: ScopeControls;
  graph: UnifiedContextSnapshot;
  environmentLabel: (id: string) => string;
  refresh: () => void;
}) {
  const latest = lastDeployment(graph.services);
  const services = [...graph.services].sort((a, b) => Number(flagged(b)) - Number(flagged(a)));
  const showEnvironment = !scope.environmentId && (scope.project?.environments.length ?? 0) > 1;
  const pending = graph.pendingChanges.count;
  return (
    <>
      <ProjectScope {...scope} />
      <ul aria-label="Service health" className="divide-y divide-border border-b border-border">
        {services.map(service => {
          const Icon = service.kind === "database" ? Database : service.kind === "compose" ? Layers : Box;
          const [label, tone] = states[service.health];
          return (
            <li key={service.serviceId} className="flex items-center gap-2.5 py-4 text-sm">
              <Icon aria-hidden className="size-4 shrink-0" />
              <div className="min-w-0 flex-1 wrap-anywhere">
                <bdi>{service.name}</bdi>
                {showEnvironment && <p className="text-xs text-fg-muted"><bdi>{environmentLabel(service.environmentId)}</bdi></p>}
                {failed(service) && <p className="text-xs text-warn">Deployment error</p>}
              </div>
              <span className={"flex items-center gap-2 text-xs " + tone}>{dot}{label}</span>
            </li>
          );
        })}
      </ul>
      {latest && (
        <div className="mt-6 space-y-1 text-sm wrap-anywhere">
          <h3 className="mb-1.5 text-xs font-medium text-fg-muted">Last deployment</h3>
          <p><bdi>{latest.service.name}</bdi> · {deploymentStatus[latest.status]}</p>
          {showEnvironment && <p className="text-xs text-fg-muted">{environmentLabel(latest.service.environmentId)}</p>}
          <time className="text-xs text-fg-muted" dateTime={latest.date}>{new Date(latest.date).toLocaleString()}</time>
        </div>
      )}
      <div className="mt-6 flex items-start justify-between gap-2 text-xs text-fg-muted">
        <details className="min-w-0 space-y-2 leading-relaxed wrap-anywhere">
          <summary className="cursor-pointer py-2.5 hover:text-fg">Project snapshot</summary>
          <p>Checked <time dateTime={graph.asOf}>{new Date(graph.asOf).toLocaleString()}</time></p>
          <p>{graph.edges.length} {graph.edges.length === 1 ? "connection" : "connections"} · {pending === null
            ? "Pending changes unknown" : `${pending} pending ${pending === 1 ? "change" : "changes"}`}</p>
          <p>Variable values masked</p>
          <p>Revision <code>{graph.graphRevision}</code></p>
        </details>
        <button type="button" aria-label="Refresh context graph" title="Refresh project and chats" disabled={scope.disabled}
          className="grid size-10 shrink-0 place-items-center rounded-lg hover:bg-surface-hover hover:text-fg disabled:opacity-50"
          onClick={refresh}><RefreshCw aria-hidden className="size-4" /></button>
      </div>
    </>
  );
}

function runningCount(count: number) {
  if (!count) return "No services confirmed running.";
  if (count === 1) return "One service is running.";
  return `${["", "", "Two", "Three", "Four", "Five"][count] ?? count} services are running.`;
}

export function AgentWelcome({ graph, projectName, disabled, turn }: {
  graph: UnifiedContextSnapshot;
  projectName: string;
  disabled: boolean;
  turn: (input: TurnRequest) => Promise<boolean>;
}) {
  const { services } = graph;
  const issues = services.filter(flagged);
  const issue = issues[0];
  const running = services.filter(service => service.health === "running").length;
  const uncertain = services.filter(service => service.health === "checking" || service.health === "unavailable").length;
  const status = issue && (failed(issue) ? "Deployment error" : states[issue.health][0]);
  const question = !issue || issues.length > 1 ? "Check service health"
    : failed(issue) ? `Why did ${issue.name} fail to deploy?`
    : issue.health === "not-running" ? `Why did ${issue.name} stop?` : `Why is ${issue.name} degraded?`;
  const button = "min-h-10 rounded-lg border border-border-strong px-3 py-2 text-[13px] font-medium hover:bg-surface-hover disabled:opacity-50";
  return (
    <div className="my-auto py-3 wrap-anywhere max-[360px]:py-1">
      <div className={"flex items-center gap-2.5 pl-1 text-sm " + (issue ? "text-warn" : uncertain || !services.length ? "text-fg-muted" : "text-ok")}>
        {dot}
        {issue ? <span><bdi>{issue.name}</bdi> · {status}</span> : <bdi>{projectName}</bdi>}
      </div>
      <h2 className="mt-3 mb-4 max-w-[34rem] text-[clamp(1.65rem,3vw,2.3rem)] leading-[1.18] font-semibold tracking-[-.045em] text-balance max-[360px]:my-2 max-[360px]:text-[1.3rem]">
        {services.length ? runningCount(running) : "No services in this view."}
        {issue && <span className="block">{issues.length === 1 ? <><bdi>{issue.name}</bdi> needs attention.</> : `${issues.length} need attention.`}</span>}
      </h2>
      <p className="max-w-lg text-[15px] leading-relaxed text-fg-muted max-[360px]:text-sm">
        {!services.length ? "Choose another environment or add a service to get started."
          : issue ? "Check recent deployments, runtime health and log excerpts."
          : uncertain ? `Health is unconfirmed for ${uncertain === 1 ? "one service" : `${uncertain} services`}.`
          : "Ask about deployments, pending changes or how your services connect."}
      </p>
      {services.length > 0 && (
        <div className="mt-4 flex flex-wrap gap-2 max-[360px]:mt-2 sm:mt-5">
          <button type="button" disabled={disabled} className={button + " bg-surface"}
            onClick={() => void turn({ kind: "diagnose", prompt: question })}>{question}</button>
          <button type="button" disabled={disabled} className={button}
            onClick={() => void turn({ kind: "ask", prompt: "How do these services connect?" })}>Show connections</button>
        </div>
      )}
    </div>
  );
}
