import "server-only";
import { randomUUID } from "node:crypto";
import { agentFailure } from "./api";
import { AgentError } from "./errors";
import type { AgentSupervisor } from "./supervisor";
import type { AgentTurnEvent, TurnRequest } from "./types";

const mediaType = "application/x-ndjson";

export function acceptsTurnStream(request: Request) {
  return request.headers.get("accept")?.toLowerCase().split(",").some(item => {
    const [type, ...options] = item.split(";").map(s => s.trim());
    return type === mediaType && !options.some(option => /^q\s*=\s*0(?:\.0*)?$/.test(option));
  });
}

export async function streamTurn(request: Request, runtime: AgentSupervisor, id: string, input: TurnRequest) {
  if (input.kind === "plan") throw new AgentError(400, "Streaming is available only for read turns.");
  // Authorize the journal before switching protocols. The supervisor checks
  // it again under the session lock when this turn actually starts.
  const { projectId, environmentId, activeDriver } = await runtime.get(id);
  if (input.expectedDriverId && input.expectedDriverId !== activeDriver) {
    throw new AgentError(409, "Driver changed. Refresh the session.");
  }
  const requestId = input.requestId ?? randomUUID();
  const scope = { sessionId: id, requestId, projectId, environmentId };
  const cancelled = new AbortController();
  const signal = AbortSignal.any([request.signal, cancelled.signal]);
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: AgentTurnEvent) => {
        if (!signal.aborted) controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
      };
      const close = () => {
        if (!cancelled.signal.aborted) controller.close();
      };
      if (signal.aborted) return close();
      signal.addEventListener("abort", close, { once: true });
      try {
        let lastReported = 0;
        const result = await runtime.turn(id, { ...input, requestId, expectedDriverId: activeDriver }, signal, (phase, characters) => {
          // Cap progress traffic even for a provider emitting single characters.
          if (characters !== undefined) {
            if (!Number.isSafeInteger(characters) || characters < 1 || Date.now() - lastReported < 150) return;
            lastReported = Date.now();
          }
          send({ ...scope, type: "phase", phase, characters });
        });
        send({ ...scope, type: "result", ...result });
      } catch (error) {
        if (!signal.aborted) {
          const failure = agentFailure(error);
          const { error: message, code } = await failure.json();
          send({ ...scope, type: "error", status: failure.status, error: message, code });
        }
      } finally {
        signal.removeEventListener("abort", close);
        if (!signal.aborted) close();
      }
    },
    cancel() { cancelled.abort(); },
  });

  return new Response(stream, { headers: {
    "Content-Type": mediaType + "; charset=utf-8",
    "Cache-Control": "no-store",
    "Vary": "Accept",
    "X-Content-Type-Options": "nosniff",
    "X-Accel-Buffering": "no",
  } });
}
