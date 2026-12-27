"use client";

import { useEffect, useState } from "react";
import type { ActionReceipt } from "@/lib/agent-runtime/receipts";
import { getTool, isToolName } from "@/lib/agent-runtime/tools/catalog";
import { RECEIPT_LIMIT, type AgentScope } from "@/lib/agent-runtime/types";
import { identifier } from "./agent-session-data";
import { request } from "./agent-transport";

const operations = {
  "service.deploy": "Deploy", "service.restart": "Restart",
  "env.update": "Update variable", "blueprint.apply": "Apply blueprint",
};
const decisions = { direct: "Run now", approved: "Approved", rejected: "Rejected" };
const outcomes = {
  unconfirmed: "Execution unconfirmed. Check the target before retrying.",
  not_sent: "Request not sent.",
  acknowledged: "Request dispatched. Result unverified.",
  failed: "Request failed. Check for partial changes.",
};

export function checkedReceipts(receipts: ActionReceipt[], { projectId, environmentId }: AgentScope) {
  if (!Array.isArray(receipts) || receipts.length > RECEIPT_LIMIT || !receipts.every(entry =>
    entry.projectId === projectId && (!environmentId || entry.environmentId === environmentId)
    && Object.hasOwn(decisions, entry.decision) && Object.hasOwn(outcomes, entry.outcome)
    && (entry.targetType === "project"
      ? entry.targetId === projectId && isToolName(entry.operation) && entry.templateVersion === undefined
        && (entry.environmentId === undefined || identifier(entry.environmentId))
      : identifier(entry.environmentId) && Object.hasOwn(operations, entry.operation))
  )) throw new Error("Invalid action receipts.");
  return receipts;
}

export function ReceiptList({ receipts }: { receipts: ActionReceipt[] }) {
  if (!receipts.length) return <p>No receipts for the targets you can access here.</p>;
  return (
    <ul className="divide-y divide-border wrap-anywhere">
      {receipts.map(entry => (
        <li key={entry.approvalId} className="space-y-1 py-3">
          <p className="text-sm font-medium text-fg">
            {entry.targetType === "project" ? getTool(entry.operation).title : (
              <>{operations[entry.operation]} · <bdi>{entry.targetId}</bdi>{entry.templateVersion && <> @ {entry.templateVersion}</>}</>
            )}
          </p>
          <p>
            {entry.targetType === "project" ? <>Project <bdi>{entry.projectId}</bdi></> : entry.targetType}
            {" · "}{entry.environmentId ? <>Environment <bdi>{entry.environmentId}</bdi></> : "All environments"}
          </p>
          <p>
            {entry.targetType === "project" && entry.decision === "direct" ? "Allowed automatically" : decisions[entry.decision]}
            {" · "}<time dateTime={entry.decidedAt}>{new Date(entry.decidedAt).toLocaleString()}</time>
          </p>
          <p>By <bdi>{entry.actorId ?? "this session"}</bdi> ({entry.role})</p>
          <p className={entry.outcome === "failed" || entry.outcome === "unconfirmed" ? "text-warn" : "text-fg"}>
            {outcomes[entry.outcome]}
          </p>
          <p>Receipt <bdi className="font-mono">{entry.approvalId}</bdi></p>
        </li>
      ))}
    </ul>
  );
}

function ScopedReceipts({ projectId, environmentId }: AgentScope) {
  const [entries, setEntries] = useState<ActionReceipt[] | null>();
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ projectId });
    if (environmentId) query.set("environmentId", environmentId);
    request<{ receipts: ActionReceipt[] }>(`/api/agent-receipts?${query}`, controller.signal)
      .then(({ receipts }) => {
        if (!controller.signal.aborted) setEntries(checkedReceipts(receipts, { projectId, environmentId }));
      }).catch(() => { if (!controller.signal.aborted) setEntries(null); });
    return () => controller.abort();
  }, [projectId, environmentId]);
  if (entries === undefined) return <p role="status">Loading receipts…</p>;
  if (!entries) return <p role="alert">Could not load receipts. Close and reopen to retry.</p>;
  return <ReceiptList receipts={entries} />;
}

export function ActionReceipts({ projectId, environmentId }: AgentScope) {
  const [open, setOpen] = useState(false);
  return (
    <section className="my-3 border-t border-border pt-2 text-xs leading-relaxed text-fg-muted">
      <details onToggle={event => setOpen(event.currentTarget.open)}>
        <summary className="cursor-pointer py-2 text-sm font-medium text-fg">Your action receipts</summary>
        {open && <ScopedReceipts key={JSON.stringify([projectId, environmentId])} projectId={projectId} environmentId={environmentId} />}
      </details>
      <p>Deleting a chat keeps up to {RECEIPT_LIMIT} recent decisions across projects, including who, when, target and request outcome. Receipts exclude chat text, tool inputs and results.</p>
    </section>
  );
}
