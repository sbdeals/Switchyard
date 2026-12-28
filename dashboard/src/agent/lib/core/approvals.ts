/**
 * Things an assistant wants to do that wait for the owner.
 *
 * What the owner sees is what runs: the exact input is stored when they are
 * asked, and only that input is used after their OK. Each one can be decided
 * once. Values only the owner may type (passwords) are never stored here.
 */
import "server-only";
import { EventEmitter } from "node:events";
import { recordActivity, type NewActivity } from "./activity";
import { all, one, run } from "./db";
import { newId } from "./ids";
import { publish } from "./live";
import type { Actor, ActorKind, Approval, ApprovalStatus, Plan } from "./types";

/** A question from this morning may no longer fit tonight. */
export const APPROVAL_TTL_MS = 12 * 60 * 60_000;

const g = globalThis as unknown as { __switchyardApprovals?: EventEmitter };
const decided = (g.__switchyardApprovals ??= new EventEmitter().setMaxListeners(0));

interface Row {
  id: string; created_at: number; expires_at: number; status: string; actor_kind: string; actor_name: string;
  actor_key: string | null; conversation_id: string | null; tool: string; input: string; plan: string;
  decided_at: number | null; decided_by: string | null; result: string | null;
}

function fromRow(row: Row): Approval {
  return {
    id: row.id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    status: row.status as ApprovalStatus,
    actor: {
      kind: row.actor_kind as ActorKind,
      name: row.actor_name,
      ...(row.actor_key ? { keyId: row.actor_key } : {}),
      ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
    },
    tool: row.tool,
    plan: JSON.parse(row.plan) as Plan,
    decidedAt: row.decided_at,
    decidedBy: row.decided_by,
    result: row.result,
  };
}

function changed(id: string): Approval {
  const approval = getApproval(id)!;
  publish({ type: "approval", approval });
  if (approval.status !== "waiting") decided.emit(id, approval);
  return approval;
}

/** The line in the activity list for a question after which nothing was done. */
export function writeDown({ id, actor, tool, plan }: Approval, end: Pick<NewActivity, "result" | "detail" | "error" | "found">): void {
  recordActivity({ actor, action: `assistant.${tool}`, title: plan.title, target: plan.target ?? null, approvalId: id, ...end });
}

/** Nobody answered in time. */
export function expireOld(now = Date.now()): void {
  const old = all<{ id: string }>("SELECT id FROM approvals WHERE status = 'waiting' AND expires_at <= ?", now);
  for (const { id } of old) {
    if (!run("UPDATE approvals SET status = 'expired', decided_at = ? WHERE id = ? AND status = 'waiting'", now, id)) continue;
    const approval = changed(id);
    writeDown(approval, { result: "refused", detail: "Nobody answered in time, and that counts as a no.", found: { at: approval.expiresAt, key: id } });
  }
}

export function getApproval(id: string): Approval | null {
  const row = one<Row>("SELECT * FROM approvals WHERE id = ?", id);
  return row ? fromRow(row) : null;
}

/** Scope before selecting the latest request. The dashboard's recent list spans every conversation and key. */
export function conversationApproval(conversationId: string, id?: string): Approval | null {
  expireOld();
  const row = one<Row>(
    `SELECT * FROM approvals WHERE actor_kind = 'assistant' AND actor_key IS NULL AND conversation_id = ?
     AND (? IS NULL OR id = ?) ORDER BY created_at DESC, id DESC LIMIT 1`,
    conversationId, id ?? null, id ?? null,
  );
  return row ? fromRow(row) : null;
}

/** What it would run. Kept apart from `Approval`, which the pages get to see. */
export function approvalInput(id: string): { input: Record<string, unknown>; stamp: string } {
  const row = one<{ input: string; stamp: string }>("SELECT input, stamp FROM approvals WHERE id = ?", id);
  return row ? { input: JSON.parse(row.input) as Record<string, unknown>, stamp: row.stamp } : { input: {}, stamp: "" };
}

export function askOwner(question: {
  actor: Actor; tool: string; input: Record<string, unknown>; plan: Plan; stamp?: string; ttlMs?: number;
}): Approval {
  expireOld();
  const { actor, tool, plan, stamp = "" } = question;
  const input = JSON.stringify(question.input);
  // An impatient assistant asks the same thing again: one card is enough.
  const same = one<{ id: string }>(
    `SELECT id FROM approvals WHERE status = 'waiting' AND tool = ? AND input = ? AND stamp = ?
      AND actor_kind = ? AND actor_key IS ? AND conversation_id IS ?`,
    tool, input, stamp, actor.kind, actor.keyId ?? null, actor.conversationId ?? null,
  );
  if (same) return getApproval(same.id)!;
  const now = Date.now();
  const id = newId("ask", now);
  run(
    `INSERT INTO approvals (id, created_at, expires_at, status, actor_kind, actor_name, actor_key, conversation_id, tool, input, plan, stamp)
     VALUES (?, ?, ?, 'waiting', ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, now, now + (question.ttlMs ?? APPROVAL_TTL_MS), actor.kind, actor.name, actor.keyId ?? null,
    actor.conversationId ?? null, tool, input, JSON.stringify(plan), stamp,
  );
  return changed(id);
}

/** The first decision counts: false if somebody already decided, or if it is too old. */
export function decide(id: string, answer: "approved" | "refused", by: string): boolean {
  expireOld();
  const done = run(
    "UPDATE approvals SET status = ?, decided_at = ?, decided_by = ? WHERE id = ? AND status = 'waiting'",
    answer, Date.now(), by, id,
  );
  if (done) changed(id);
  return done === 1;
}

function takeBack(open: { id: string }[], reason: string, detail: string): void {
  for (const { id } of open) {
    if (!run("UPDATE approvals SET status = 'expired', decided_at = ?, result = ? WHERE id = ? AND status = 'waiting'", Date.now(), reason, id)) continue;
    writeDown(changed(id), { result: "refused", detail });
  }
}

/** Take back what a conversation was still asking for, because the owner stopped it. `only`: just these questions. */
export const withdraw = (conversationId: string, only?: readonly string[]): void =>
  takeBack(
    all<{ id: string }>("SELECT id FROM approvals WHERE status = 'waiting' AND conversation_id = ?", conversationId).filter(({ id }) => !only || only.includes(id)),
    "You stopped it.", "The conversation was stopped before anybody answered.",
  );

/** A pending request belongs to the key and permissions that created it. */
export function withdrawAllOf(keyId: string, reason: "revoked" | "permissions" = "revoked"): void {
  const pending = all<{ id: string }>("SELECT id FROM approvals WHERE status = 'waiting' AND actor_key = ?", keyId);
  if (reason === "permissions") takeBack(pending, "The owner changed this assistant's permissions.", "Its permissions changed before anybody answered.");
  else takeBack(pending, "You took its key back.", "Its key was taken back before anybody answered.");
}

/** Say how an approved one ended. */
export function finishApproval(id: string, status: "done" | "failed", result: string): void {
  if (run("UPDATE approvals SET status = ?, result = ? WHERE id = ? AND status = 'approved'", status, result, id)) changed(id);
}

/** All that wait, because each of them needs an answer, or the latest of every kind. */
export function listApprovals(status?: "waiting"): Approval[] {
  expireOld();
  return all<Row>(`SELECT * FROM approvals ${status ? "WHERE status = 'waiting' ORDER BY id DESC" : "ORDER BY id DESC LIMIT 50"}`).map(fromRow);
}

/** A restart lost the work that was running: say so instead of leaving it "approved" forever. */
export function closeInterruptedApprovals(): void {
  const error = "Switchyard was restarted while this was running. Check whether it was done.";
  for (const { id } of all<{ id: string }>("SELECT id FROM approvals WHERE status = 'approved'")) {
    finishApproval(id, "failed", error);
    // Once the work has begun it has its line, which is ended with all the others.
    if (!one("SELECT id FROM activity WHERE approval_id = ?", id)) writeDown(getApproval(id)!, { result: "failed", error });
  }
}

/** Wait until the owner has answered, or it is too late to. null: still open after `timeoutMs`, or the caller gave up. */
export const waitForAnswer = (id: string, timeoutMs: number, signal?: AbortSignal) => waitWhile(["waiting"], id, timeoutMs, signal);

/**
 * Wait until it is refused, expired or carried out (`approved` alone is not the
 * end). null: still open after `timeoutMs`, or the caller gave up.
 */
export const waitForOutcome = (id: string, timeoutMs: number, signal?: AbortSignal) => waitWhile(["waiting", "approved"], id, timeoutMs, signal);

async function waitWhile(open: readonly ApprovalStatus[], id: string, timeoutMs: number, signal?: AbortSignal): Promise<Approval | null> {
  const ended = (approval: Approval | null) => approval && !open.includes(approval.status) ? approval : null;
  const now = ended(getApproval(id));
  if (now || signal?.aborted) return now;
  return new Promise((resolve) => {
    const finish = (approval: Approval | null) => {
      clearTimeout(timer);
      decided.off(id, onChange);
      signal?.removeEventListener("abort", onAbort);
      resolve(approval);
    };
    const onChange = (approval: Approval) => { if (ended(approval)) finish(approval); };
    const onAbort = () => finish(null);
    const timer = setTimeout(() => finish(ended(getApproval(id))), timeoutMs);
    decided.on(id, onChange);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
