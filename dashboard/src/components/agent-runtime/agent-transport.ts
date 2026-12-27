import { ApiError, apiFetch } from "@/lib/api-client";
import { SESSION_EXPIRED_MESSAGE } from "@/lib/action-call";
import { setSessionExpired } from "@/lib/session-expiry";
import type {
  AgentScope, AgentSession, AgentTurnEvent, ApprovalDecision, ApprovalRecord, ToolCallRecord, TurnRequest,
} from "@/lib/agent-runtime/types";

const options = { cache: "no-store", mode: "same-origin", redirect: "error" } as const;
const ndjson = "application/x-ndjson";

function post(body: object, Accept = "application/json") {
  return { method: "POST", headers: { "Content-Type": "application/json", Accept }, body: JSON.stringify(body) };
}

function mediaType(response: Response) {
  return response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
}

export class TransportInterrupted extends Error {}

function send(url: string, init: RequestInit) {
  return apiFetch(url, { ...options, ...init }).catch((cause) => {
    if (cause instanceof ApiError) throw cause;
    throw new TransportInterrupted();
  });
}

export async function request<T>(url: string, signal: AbortSignal, body?: object): Promise<T> {
  const response = await send(url, { signal, ...(body && post(body)) });
  if (mediaType(response) !== "application/json") throw new Error("Unexpected agent response.");
  const data: T = await response.json();
  signal.throwIfAborted();
  return data;
}

/** Only the reviewed private field can accompany approval. Never retain or echo the answer. */
export async function submitDecision(
  sessionId: string, approval: ApprovalRecord | ToolCallRecord, decision: ApprovalDecision,
  signal: AbortSignal, fields?: Record<string, string>,
) {
  const url = `/api/agent-sessions/${sessionId}/approvals/${approval.id}`;
  const body = { decision, actionDigest: approval.actionDigest };
  if (decision !== "approve" || !("name" in approval) || approval.name !== "ask_for_secret" || !approval.secretField) {
    return request<{ session: AgentSession }>(url, signal, body);
  }
  const key = approval.secretField;
  const value = fields && Object.hasOwn(fields, key) ? fields[key] : undefined;
  if (typeof value !== "string" || !value.trim()) throw new ApiError("Enter the private value to approve.", 400);
  if (value.length > 16_384) throw new ApiError("Enter at most 16,384 characters.", 400);
  try {
    return await request<{ session: AgentSession }>(url, signal, { ...body, fields: { [key]: value } });
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 401) throw cause;
    if (cause instanceof ApiError && cause.status === 400) throw new ApiError("Check the private value.", 400);
    throw new Error("Unconfirmed private input.");
  }
}

/** A dropped acknowledgement can follow a successful unlink. Probe the exact record, never repeat the DELETE. */
export async function deleteSession(id: string, signal: AbortSignal) {
  const url = `/api/agent-sessions/${id}`;
  const unconfirmed = () => new ApiError("Could not verify deletion. Reload chat history before trying again.", 409);
  const missing = (cause: unknown) => cause instanceof ApiError && cause.status === 404 && cause.message === "Session not found.";
  try {
    const response = await send(url, { signal, method: "DELETE" });
    if (response.status !== 204) throw unconfirmed();
  } catch (cause) {
    if (!missing(cause) && !(cause instanceof TransportInterrupted) && !(cause instanceof ApiError && cause.status >= 500)) {
      throw cause;
    }
  }
  signal.throwIfAborted();
  try {
    await request(url, signal);
  } catch (cause) {
    signal.throwIfAborted();
    if (missing(cause)) return;
    if (cause instanceof ApiError && [401, 403].includes(cause.status)) throw cause;
  }
  throw unconfirmed();
}

type StreamRequest = TurnRequest & { kind: "ask" | "diagnose"; requestId: string };
type Phase = Extract<AgentTurnEvent, { type: "phase" }>;

export async function streamTurn(
  scope: AgentScope, sessionId: string, input: StreamRequest, signal: AbortSignal,
  onPhase: (phase: Phase) => void,
) {
  try {
    return await receiveTurn(scope, sessionId, input, signal, onPhase);
  } catch (cause) {
    // A tool may already have changed the workspace. Do not offer a blind retry.
    if (input.tools && (cause instanceof TransportInterrupted || (cause instanceof ApiError && cause.status >= 500))) {
      throw new Error("Unconfirmed tool request.");
    }
    throw cause;
  }
}

/** Never render upstream fragments. Only a persisted, redacted result supplies answer text. */
async function receiveTurn(
  scope: AgentScope, sessionId: string, input: StreamRequest, signal: AbortSignal,
  onPhase: (phase: Phase) => void,
) {
  const url = `/api/agent-sessions/${sessionId}/turns`;
  const response = await send(url, { signal, ...post(input, ndjson) });
  signal.throwIfAborted();
  if (!response.body || mediaType(response) !== ndjson) throw new Error("Expected a turn stream.");

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  let size = 0;
  let buffer = "";
  let result: Extract<AgentTurnEvent, { type: "result" }> | undefined;
  try {
    while (true) {
      const { done, value } = await reader.read().catch(() => { throw new TransportInterrupted(); });
      signal.throwIfAborted();
      size += value?.length ?? 0;
      // Allow space for a full session and its context, but bound unterminated lines.
      if (size > 32 * 1024 * 1024) throw new Error("Oversized turn stream.");
      // Search each new chunk only once. A journal can span many network packets.
      const lines = decoder.decode(value, { stream: !done }).split("\n");
      lines[0] = buffer + lines[0];
      buffer = done ? "" : lines.pop()!;
      for (const line of lines) {
        if (!line.trim()) continue;
        let event: AgentTurnEvent;
        try { event = JSON.parse(line); }
        catch {
          if (done && !result) throw new TransportInterrupted();
          throw new Error("Invalid turn event.");
        }
        if (result || event.sessionId !== sessionId || event.requestId !== input.requestId
          || event.projectId !== scope.projectId || event.environmentId !== scope.environmentId) {
          throw new Error("Unexpected turn event.");
        }
        if (event.type === "phase" && ["context", "driver", "saving"].includes(event.phase)
          && (event.characters === undefined || (event.phase === "driver" && Number.isSafeInteger(event.characters)
            && event.characters >= 0))) {
          onPhase(event);
        } else if (event.type === "result" && event.session && event.snapshot
          && (event.replayed === undefined || event.replayed === true)) {
          result = event;
        } else if (event.type === "error" && Number.isInteger(event.status) && event.status >= 400 && event.status <= 599
          && typeof event.error === "string" && (event.code === undefined || typeof event.code === "string")) {
          if (event.status === 401 || event.code === "unauthenticated") {
            setSessionExpired(true);
            throw new ApiError(SESSION_EXPIRED_MESSAGE, 401, "unauthenticated");
          }
          // Later calls in a turn can fail validation after earlier calls have run.
          if (input.tools && event.status === 400) throw new Error("Unconfirmed tool request.");
          throw new ApiError(event.error, event.status, event.code);
        } else {
          throw new Error("Invalid turn event.");
        }
      }
      if (done) break;
    }
    if (!result) throw new TransportInterrupted();
    return result;
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}
