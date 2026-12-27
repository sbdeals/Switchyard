import Link from "next/link";
import type { ApprovalRecord } from "@/lib/agent-runtime/types";
import type { UnifiedContextSnapshot } from "@/lib/context-graph/types";
import { serializeDeeplink } from "@/lib/deeplink";

const labels = {
  "service.deploy": "Deploy",
  "service.restart": "Restart",
  "env.update": "Update variable",
  "blueprint.apply": "Apply blueprint",
};

function decision({ action, status }: ApprovalRecord) {
  if (status === "rejected") return "Request rejected.";
  if (status === "failed") return "Request failed. Check for partial changes before trying again.";
  if (status !== "executed") return "Execution unconfirmed. Check the target before proposing another change.";
  switch (action.kind) {
    case "service.restart": return "Request dispatched. Restart unverified.";
    case "service.deploy": return "Request dispatched. Deployment outcome unverified.";
    case "env.update": return "Variable update dispatched. Deploy separately to apply it.";
    case "blueprint.apply": return "Request dispatched. Check the environment for the new service.";
  }
}

export function ActionOutcome({ approval, graph, environmentName, onRefresh, disabled }: {
  approval: ApprovalRecord;
  graph: UnifiedContextSnapshot;
  environmentName?: string;
  onRefresh?: () => void;
  disabled?: boolean;
}) {
  const { action, status } = approval;
  if (status === "pending_approval") return null;
  const warn = status === "failed" || status === "approved";
  const deploy = action.kind === "service.deploy";
  const lifecycle = status !== "rejected" && (deploy || action.kind === "service.restart");

  // The session hook checks project scope. An all-environments graph still
  // requires an exact match on both the approved environment and service.
  const service = lifecycle && (graph.scope.environmentId === undefined || graph.scope.environmentId === action.environmentId)
    ? graph.services.find((s) => s.serviceId === action.targetId && s.environmentId === action.environmentId)
    : undefined;
  const observed = Date.parse(graph.asOf);
  const completed = Date.parse(approval.completedAt ?? "");
  const decided = Date.parse(approval.decidedAt ?? "");
  const fresh = service && status !== "approved" && observed > completed && (approval.decidedAt === undefined || completed >= decided);
  const history = deploy && service?.kind !== "database";
  // A deployment can be created while the dispatch request is in flight.
  // Even a new record has no ID tying it to this approval.
  const deployment = fresh && history ? service.deployments.find((item) => {
    const created = Date.parse(item.createdAt ?? "");
    return created > decided && created <= observed;
  }) : undefined;

  return (
    <div data-approval-status={status} className="space-y-1 rounded-2xl border border-border-strong p-3.5 text-sm wrap-anywhere">
      <p className="font-medium">{labels[action.kind]} · <bdi>{action.targetName}</bdi> · <bdi>{environmentName ?? action.environmentId}</bdi></p>
      <p role={warn ? "alert" : "status"} className={warn ? "text-danger" : undefined}>
        {decision(approval)}
      </p>
      {lifecycle && <>
        {fresh ? (
          <div className="text-[13px] text-fg-muted">
            <p>Runtime {service.health.replace("-", " ")} · Snapshot <time dateTime={graph.asOf}>{new Date(observed).toLocaleString()}</time></p>
            {deployment?.createdAt && <p>Deployment record · {deployment.status} · Created{" "}
              <time dateTime={deployment.createdAt}>{new Date(deployment.createdAt).toLocaleString()}</time>
            </p>}
          </div>
        ) : <p className="text-[13px] text-fg-muted">No service status available since this request.</p>}
        <div className="-mb-2 flex flex-wrap items-center gap-x-4 text-[13px]">
          {service && (
            <Link href={`/?${serializeDeeplink("", service.serviceId, history ? "deployments" : "overview")}`}
              prefetch={false} target="_blank" rel="noopener noreferrer" className="py-2 underline underline-offset-4">
              {history ? "Deployment history" : "Service overview"} (new tab)
            </Link>
          )}
          {onRefresh && <button type="button" disabled={disabled} onClick={onRefresh}
            className="py-2 font-medium text-brand hover:underline disabled:opacity-50">Refresh status</button>}
        </div>
      </>}
    </div>
  );
}
