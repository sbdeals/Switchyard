import { useEffect, useState } from "react";
import { Check, X } from "lucide-react";
import type { ApprovalDecision, ApprovalRecord } from "@/lib/agent-runtime/types";

export function ApprovalCard({ approval, environmentName, disabled, stale, onDecision }: {
  approval: ApprovalRecord;
  environmentName: string;
  disabled: boolean;
  stale: boolean;
  onDecision: (decision: ApprovalDecision) => void;
}) {
  const { action, expiresAt } = approval;
  const [expired, setExpired] = useState(() => !(Date.parse(expiresAt) > Date.now()));
  useEffect(() => {
    const timer = window.setTimeout(() => setExpired(true), Date.parse(expiresAt) - Date.now());
    return () => window.clearTimeout(timer);
  }, [expiresAt]);
  const pending = approval.status === "pending_approval" && !expired;
  return (
    <article aria-label={`${action.kind} for ${action.targetName}`} className="space-y-3 rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-surface)] p-4 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <code className="font-medium">{action.kind}</code>
        <span className={action.risk === "high"
          ? "rounded-full bg-[var(--color-danger-soft)] px-2 py-0.5 text-[var(--color-danger)]"
          : "rounded-full bg-[var(--color-warn-soft)] px-2 py-0.5 text-[var(--color-warn)]"}>
          {action.risk} risk
        </span>
      </div>
      <p className="break-all">{environmentName} / <strong>{action.targetName}</strong> · <code>{action.targetId}</code></p>
      <pre aria-label="Proposed changes" className="rounded-lg bg-[var(--color-code-bg)] p-3 leading-relaxed whitespace-pre-wrap break-all">{action.diff}</pre>
      {expired ? (
        <p className="text-[var(--color-warn)]">Expired. Request a new plan.</p>
      ) : stale ? (
        <p className="text-[var(--color-warn)]">The project changed. Review a new plan before executing.</p>
      ) : (
        <p className="text-[var(--color-fg-muted)]">Expires <time dateTime={expiresAt}>{new Date(expiresAt).toLocaleString()}</time></p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={disabled || !pending || stale}
          onClick={() => onDecision("approve")}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--color-brand-strong)] px-3 py-2.5 font-medium text-white hover:bg-[var(--color-brand-deep)] disabled:opacity-50"
        >
          <Check aria-hidden className="size-4" /> Approve &amp; Execute
        </button>
        <button
          type="button"
          disabled={disabled || !pending}
          onClick={() => onDecision("reject")}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--color-border-strong)] px-3 py-2.5 font-medium hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
        >
          <X aria-hidden className="size-4" /> Reject
        </button>
      </div>
    </article>
  );
}
