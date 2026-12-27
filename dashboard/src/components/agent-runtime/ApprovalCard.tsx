import { useEffect, useId, useState } from "react";
import { Check, X } from "lucide-react";
import type { ApprovalDecision, ApprovalRecord } from "@/lib/agent-runtime/types";

export function useReviewExpiry(expiresAt: string) {
  const [expired, setExpired] = useState(() => !(Date.parse(expiresAt) > Date.now()));
  useEffect(() => {
    const timer = window.setTimeout(() => setExpired(true), Date.parse(expiresAt) - Date.now());
    return () => window.clearTimeout(timer);
  }, [expiresAt]);
  // A background tab can delay the timer until after the next click.
  return { expired, stillValid: () => !expired && Date.parse(expiresAt) > Date.now() };
}

export function ApprovalCard({ approval, environmentName, disabled, stale, blocked, onDecision, inChat = false }: {
  approval: ApprovalRecord;
  environmentName: string;
  disabled: boolean;
  stale: boolean;
  blocked?: string;
  inChat?: boolean;
  onDecision: (decision: ApprovalDecision) => void;
}) {
  const { action, expiresAt } = approval;
  const target = useId();
  const changes = useId();
  const { expired, stillValid } = useReviewExpiry(expiresAt);
  const pending = approval.status === "pending_approval" && !expired;
  const warning = blocked || (stale && "The project changed. Review a new plan before executing.");
  function decide(decision: ApprovalDecision) {
    if (disabled || !pending || (decision === "approve" && warning) || !stillValid()) return;
    onDecision(decision);
  }
  const information = <>
      <div className="flex flex-wrap items-center gap-2">
        <code className="font-medium">{action.kind}</code>
        <span className={action.risk === "high"
          ? "rounded-full bg-[var(--color-danger-soft)] px-2 py-0.5 text-[var(--color-danger)]"
          : "rounded-full bg-[var(--color-warn-soft)] px-2 py-0.5 text-[var(--color-warn)]"}>
          {action.risk} risk
        </span>
      </div>
      <p id={target} className="wrap-anywhere">
        <bdi>{environmentName}</bdi> / <strong dir="auto">{action.targetName}</strong>
        <span className="mt-1 block text-[var(--color-fg-muted)]">
          Environment ID <code>{action.environmentId}</code> · Target ID <code>{action.targetId}</code>
        </span>
      </p>
  </>;
  const diff = <pre id={changes} aria-label="Proposed changes" className="rounded-lg bg-[var(--color-code-bg)] p-3 leading-relaxed whitespace-pre-wrap break-all">{action.diff}</pre>;
  const restart = inChat && action.kind === "service.restart";
  return (
    <article aria-label={`${action.kind} for ${action.targetName} in ${action.environmentId}`} className="space-y-3 rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-surface)] p-4 text-xs">
      {inChat ? <details className="space-y-2">
        <summary className="cursor-pointer text-fg-muted hover:text-fg">{action.risk === "high" ? "High" : "Medium"} risk · Review details</summary>
        {information}
        {restart && diff}
      </details> : information}
      {!restart && diff}
      {expired ? (
        <p className="text-[var(--color-warn)]">Expired. Request a new plan.</p>
      ) : warning ? (
        <p className="text-[var(--color-warn)]">{warning}</p>
      ) : (
        <p className="text-[var(--color-fg-muted)]">Expires <time dateTime={expiresAt}>{new Date(expiresAt).toLocaleString()}</time></p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={disabled || !pending || !!warning}
          aria-describedby={`${target} ${changes}`}
          onClick={() => decide("approve")}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--color-brand-strong)] px-3 py-2.5 font-medium text-white hover:bg-[var(--color-brand-deep)] disabled:opacity-50"
        >
          <Check aria-hidden className="size-4" /> {inChat ? ({
            "service.restart": "Approve restart", "service.deploy": "Approve deployment",
            "env.update": "Save reference", "blueprint.apply": "Create stopped app",
          })[action.kind] : "Approve & Execute"}
        </button>
        <button
          type="button"
          disabled={disabled || !pending}
          aria-describedby={target}
          onClick={() => decide("reject")}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--color-border-strong)] px-3 py-2.5 font-medium hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
        >
          <X aria-hidden className="size-4" /> Reject
        </button>
      </div>
    </article>
  );
}
