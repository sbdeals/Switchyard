import { useLayoutEffect, useRef } from "react";
import { Check, Loader2, Wrench } from "lucide-react";
import type { AgentSettings } from "@/lib/agent-runtime/preferences-types";
import { getTool } from "@/lib/agent-runtime/tools/catalog";
import type { AgentSession, AgentTurn, ApprovalDecision, ApprovalRecord, ToolCallRecord, TurnRequest } from "@/lib/agent-runtime/types";
import type { UnifiedContextSnapshot } from "@/lib/context-graph/types";
import { ActionOutcome } from "./ActionOutcome";
import { AgentWelcome } from "./AgentContext";
import { ApprovalCard } from "./ApprovalCard";
import type { DriverOption } from "./DriverPicker";
import { ToolReview } from "./ToolReview";
import { canChange } from "./agent-composer-actions";

interface ReviewProps {
  graph: UnifiedContextSnapshot;
  projectName: string;
  environmentLabel: (id: string) => string;
  settings: AgentSettings;
  disabled: boolean;
  decide: (approval: ApprovalRecord | ToolCallRecord, decision: ApprovalDecision, fields?: Record<string, string>) => void;
  refresh: () => void;
}

const verbs = {
  "service.restart": "Restart", "service.deploy": "Deploy", "blueprint.apply": "Add template", "env.update": "Change variables for",
};
const turnKinds = { diagnose: "Health check", plan: "Change request", ask: "Project context" };

function Review({ approval, graph, settings, projectName, environmentLabel, disabled, decide, refresh }: ReviewProps & {
  approval: ApprovalRecord;
}) {
  if (approval.status !== "pending_approval") {
    return <ActionOutcome approval={approval} graph={graph} environmentName={environmentLabel(approval.action.environmentId)}
      disabled={disabled} onRefresh={refresh} />;
  }
  const { action } = approval;
  const environment = environmentLabel(action.environmentId);
  const blocked = canChange(settings, action.kind) ? undefined
    : settings.canEdit ? "This action is disabled in Agent settings." : "Read only. Changes are disabled.";
  return (
    <div data-agent-review className="rounded-2xl border border-warn/35 bg-warn-soft p-3.5 sm:p-4 [&>article]:mt-3 [&>article]:border-0 [&>article]:bg-transparent [&>article]:p-0">
      <h3 className="text-base font-semibold tracking-tight">
        {verbs[action.kind]} <bdi>{action.targetName}</bdi> in <bdi>{environment}</bdi>?
      </h3>
      <p className="mt-1 text-sm text-fg-muted">
        <bdi>{projectName}</bdi>
        {action.kind === "service.restart" && " · The service will stop and start. Users may briefly lose access."}
      </p>
      <ApprovalCard inChat approval={approval} environmentName={environment}
        disabled={disabled} blocked={blocked} stale={action.graphRevision !== graph.graphRevision}
        onDecision={decision => decide(approval, decision)} />
    </div>
  );
}

function source(turn: AgentTurn, drivers: DriverOption[]) {
  if (turn.manual) return "Manual request";
  if (turn.driverId === "builtin") return "Built-in analyzer";
  const name = drivers.find(item => item.id === turn.driverId)?.name ?? "Former connection";
  return turn.source === "builtin" ? `Built-in analyzer · Fallback for ${name}` : name;
}

export function turnLabel(turn: AgentTurn, approvals: ApprovalRecord[]) {
  if (turn.prompt) return turn.prompt;
  if (turn.tools?.length) return getTool(turn.tools[0].name).title;
  const request = approvals.find(item => turn.approvalIds.includes(item.id));
  if (!request) return turn.kind === "plan" ? "Review change" : "Check service health";
  const { action } = request;
  const label = `${verbs[action.kind]} ${action.targetName}`;
  return request.runNow ? label : `Review · ${label}`;
}

function Prompt({ text }: { text: string }) {
  return (
    <p dir="auto" className="ml-auto w-fit max-w-[90%] rounded-2xl rounded-br-sm bg-brand-soft px-4 py-2 whitespace-pre-wrap">
      {text}
    </p>
  );
}

export function AgentConversation({ session, drivers, pendingPrompt, progress, partial, submission, turn, ...review }: ReviewProps & {
  session: AgentSession | null;
  drivers: DriverOption[];
  pendingPrompt: string;
  progress: string;
  partial: string;
  submission: number;
  turn: (input: TurnRequest) => Promise<boolean>;
}) {
  const log = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const showWelcome = !session?.turns.length && !session?.approvals.length && !pendingPrompt && !progress;
  useLayoutEffect(() => { pinned.current = true; }, [submission]);
  useLayoutEffect(() => {
    const panel = log.current;
    if (!panel) return;
    if (showWelcome) panel.scrollTop = 0;
    else if (pinned.current) {
      panel.scrollTop = panel.scrollHeight;
      // On a phone a review may exceed the entire visible history. Start at
      // the exact action and scope rather than dropping onto the approval.
      const card = panel.lastElementChild?.querySelector("[data-agent-review]");
      if (card) {
        const offset = card.getBoundingClientRect().top - panel.getBoundingClientRect().top;
        if (offset < 8) panel.scrollTop += offset - 8;
      }
    }
  }, [showWelcome, submission, session?.id, session?.turns.length, session?.updatedAt, pendingPrompt, progress, partial]);

  const turns = session?.turns ?? [];
  const approvals = session?.approvals ?? [];
  const environment = review.graph.scope.environmentId;
  // Switching away and back cannot make a request from the old driver current.
  const lastHandoff = Date.parse(session?.handoffs.at(-1)?.createdAt ?? "");
  // Older sessions can contain a review without a corresponding turn.
  const orphaned = approvals.filter(approval => !turns.some(item => item.approvalIds.includes(approval.id)));
  return (
    <div ref={log} tabIndex={0} role="log" aria-label="Conversation history"
      onScroll={event => {
        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
        pinned.current = showWelcome || scrollHeight - scrollTop - clientHeight < 64;
      }}
      className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain px-4 py-4 text-[15px] leading-relaxed wrap-anywhere max-[360px]:py-2 sm:px-[clamp(1.5rem,3.2vw,3.125rem)] sm:py-6">
      {showWelcome && (
        <AgentWelcome graph={review.graph} projectName={review.projectName} disabled={review.disabled} turn={turn} />
      )}
      {turns.map(item => (
        <div key={item.id} className="space-y-4">
          <Prompt text={turnLabel(item, approvals)} />
          <p className="flex items-center gap-2 text-[13px] text-fg-muted">
            {item.tools?.length ? <Wrench aria-hidden className="size-4 shrink-0" /> : <Check aria-hidden className="size-4 shrink-0 text-ok" />}
            <span><bdi>{source(item, drivers)}</bdi> · {item.tools?.length ? "Tools" : turnKinds[item.kind]}</span>
          </p>
          {item.response && <p dir="auto" className="max-w-prose whitespace-pre-wrap">{item.response}</p>}
          {item.tools?.map(call => (
            <ToolReview key={call.id + ":" + call.actionDigest} call={call} settings={review.settings}
              services={review.graph.services}
              projectName={review.projectName} environmentName={environment ? review.environmentLabel(environment) : "All environments"}
              graphRevision={review.graph.graphRevision}
              driverChanged={session?.activeDriver !== item.driverId || lastHandoff > Date.parse(call.createdAt)}
              disabled={review.disabled} decide={review.decide} />
          ))}
          {approvals.filter(approval => item.approvalIds.includes(approval.id)).map(approval => (
            <Review key={approval.id} {...review} approval={approval} />
          ))}
        </div>
      ))}
      {orphaned.map(approval => <Review key={approval.id} {...review} approval={approval} />)}
      {pendingPrompt && <Prompt text={pendingPrompt} />}
      {progress && <p className="flex items-center gap-2 text-sm text-fg-muted" role="status">
        <Loader2 aria-hidden className="size-4 shrink-0 animate-spin" />{progress}
      </p>}
      {partial && <p dir="auto" className="max-w-prose whitespace-pre-wrap">{partial}</p>}
    </div>
  );
}
