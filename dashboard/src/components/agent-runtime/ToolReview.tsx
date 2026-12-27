import { useCallback, useId, useRef } from "react";
import { Check, X } from "lucide-react";
import { toolPermission, type AgentSettings } from "@/lib/agent-runtime/preferences-types";
import { getTool } from "@/lib/agent-runtime/tools/catalog";
import type { ApprovalDecision, ToolCallRecord } from "@/lib/agent-runtime/types";
import type { ServiceContextNode } from "@/lib/context-graph/types";
import { useReviewExpiry } from "./ApprovalCard";

const risk = { look: "Read only", change: "Makes changes", danger: "High risk" };
const mode = { ask: "Ask", allow: "Allow", deny: "Deny" };
const status = {
  pending_approval: "Review required", approved: "Execution unconfirmed",
  executed: "Executed", failed: "Failed", denied: "Denied", rejected: "Rejected",
};
const code = "max-h-52 overflow-auto rounded-lg bg-code-bg p-3 text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere";

interface ReviewProps {
  call: ToolCallRecord;
  services?: ServiceContextNode[];
  settings: AgentSettings;
  graphRevision: string;
  driverChanged: boolean;
  disabled: boolean;
  decide: (call: ToolCallRecord, decision: ApprovalDecision, fields?: Record<string, string>) => void;
}

function approvalBlock({ call, settings, graphRevision, driverChanged }: ReviewProps) {
  const permission = toolPermission(settings, call.name);
  if (call.mode === "deny" || permission === "deny") return "This tool is disabled for this project.";
  if (driverChanged) return "The driver changed. Request a new review.";
  if (!settings.revision || call.settingsRevision !== settings.revision || permission !== call.mode) {
    return "Agent settings changed. Request a new review.";
  }
  if (call.graphRevision !== graphRevision) return "The project changed. Request a new review.";
  if (!call.preview || (call.name === "ask_for_secret") !== !!call.secretField) return "Incomplete request. Request a new review.";
}

function Decision(props: ReviewProps & { context: string }) {
  const { call, disabled, decide, context } = props;
  const { expired, stillValid } = useReviewExpiry(call.expiresAt);
  const blocked = expired ? "Expired. Request a new review." : approvalBlock(props);
  // Keep private answers out of React state and the conversation, including on a scope change.
  const secret = useRef<HTMLInputElement>(null);
  const attach = useCallback((input: HTMLInputElement | null) => {
    if (!input) return;
    secret.current = input;
    return () => {
      input.value = "";
      secret.current = null;
    };
  }, []);

  function submit(decision: ApprovalDecision) {
    const input = secret.current;
    if (disabled || !stillValid() || (decision === "approve" && blocked)) {
      if (input) input.value = "";
      return;
    }
    if (decision === "approve" && call.secretField) {
      if (!input?.reportValidity()) return;
      const value = input.value;
      input.value = "";
      decide(call, decision, { [call.secretField]: value });
      return;
    }
    if (input) input.value = "";
    decide(call, decision);
  }

  return <>
    {call.secretField && !blocked && !disabled && (
      <label className="block font-medium">
        Private value for <code>{call.secretField}</code>
        <input ref={attach} type="password" required pattern=".*\S.*" autoComplete="new-password" spellCheck={false}
          autoCapitalize="none" autoCorrect="off" className="sy-field mt-1 block text-base sm:text-sm" />
      </label>
    )}
    {blocked ? <p className="text-sm text-warn">{blocked}</p> : (
      <p className="text-xs text-fg-muted">Expires <time dateTime={call.expiresAt}>{new Date(call.expiresAt).toLocaleString()}</time></p>
    )}
    <div className="flex flex-wrap gap-2">
      <button type="button" disabled={disabled || !!blocked} aria-describedby={context} onClick={() => submit("approve")} className="sy-primary disabled:cursor-not-allowed disabled:opacity-50">
        <Check aria-hidden className="size-4" /> {call.secretField ? "Save and deploy" : "Approve once"}
      </button>
      <button type="button" disabled={disabled || expired} aria-describedby={context} onClick={() => submit("reject")} className="sy-button disabled:cursor-not-allowed disabled:opacity-50">
        <X aria-hidden className="size-4" /> Reject
      </button>
    </div>
  </>;
}

function ToolInput({ call, services }: Pick<ReviewProps, "call" | "services">) {
  if (!call.preview) return null;
  const raw = <pre tabIndex={0} aria-label="Tool input" dir="ltr" className={code}>{call.preview}</pre>;
  if (call.name !== "run_in_app") return raw;
  let input: unknown;
  try { input = JSON.parse(call.preview); } catch { return raw; }
  if (!input || typeof input !== "object" || !("app" in input) || !("command" in input)) return raw;
  const { app, command } = input;
  if (typeof app !== "string" || typeof command !== "string" ||
      /[\p{Cf}\p{Zl}\p{Zp}]/u.test(command + app)) return raw;
  const name = services?.find(service => service.serviceId === app)?.name;
  return (
    <div className="overflow-hidden rounded-lg bg-code-bg">
      <div className="border-b border-border px-3 py-2 text-xs text-fg-muted">
        App · <bdi className="font-medium text-fg">{name || app}</bdi>
        {name && name !== app && <> · <bdi>{app}</bdi></>}
      </div>
      <pre tabIndex={0} aria-label="Command preview" dir="ltr" className={code}>{command}</pre>
      <details className="px-3 pb-2 text-xs text-fg-muted">
        <summary className="cursor-pointer hover:text-fg">Request data</summary>
        {raw}
      </details>
    </div>
  );
}

export function ToolReview({ projectName, environmentName, ...props }: ReviewProps & {
  projectName: string;
  environmentName: string;
}) {
  const { call } = props;
  const tool = getTool(call.name);
  const pending = call.status === "pending_approval";
  const warning = call.status === "failed" || call.status === "approved";
  const context = useId();
  const preview = <ToolInput call={call} services={props.services} />;
  return (
    <article data-agent-review={pending || undefined} data-tool-status={call.status}
      className={`space-y-2.5 rounded-2xl border p-3.5 text-sm sm:p-4 ${pending ? "border-warn/35 bg-warn-soft" : "border-border-strong"}`}>
      <div id={context} className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-x-3">
          <h3 className="font-semibold tracking-tight">{tool.title}</h3>
          <span role={warning ? "alert" : "status"} className={warning ? "text-danger" : pending ? "text-warn" : "text-fg-muted"}>
            {status[call.status]}
          </span>
        </div>
        <p className="text-[13px] text-fg-muted">
          <bdi>{projectName}</bdi> / <bdi>{environmentName}</bdi> · <span className={tool.risk === "danger" ? "font-medium text-danger" : undefined}>{risk[tool.risk]}</span>
        </p>
        {pending && <p>{tool.description}</p>}
      </div>
      {pending ? <>
        {preview}
        <Decision {...props} context={context} />
      </> : <>
        {call.output && <pre tabIndex={0} aria-label="Tool output" dir="ltr" className={code}>{call.output}</pre>}
        <details className="space-y-2 text-xs text-fg-muted">
          <summary className="cursor-pointer hover:text-fg">Request details · {mode[call.mode]}</summary>
          <p>{tool.description}</p>
          <p><code>{call.name}</code> · Request <code>{call.id}</code></p>
          {preview}
        </details>
      </>}
    </article>
  );
}
