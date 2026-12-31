import { ApiProblem } from "@/agent/components/shell/api";
import { noticeSessionExpired } from "@/agent/lib/session-expiry";

type Operation = "hear" | "say";

/** Retrying speech must never mean sending a request for the assistant to act again. */
export function voiceProblem(what: Operation, detail?: string): ApiProblem {
  const failure = what === "hear" ? "Speech recognition failed." : "Speech synthesis failed.";
  const recovery = what === "hear" ? "Click the microphone to try again, or type your message."
    : "For a reply, choose Read aloud to retry just the audio.";
  return new ApiProblem([failure, detail !== failure && detail, recovery].filter(Boolean).join(" "));
}

/** Sound to this Switchyard and back. It goes nowhere else. Throws an ApiProblem with a sentence for the person. */
export async function voiceCall(what: Operation, body: Blob | string | null, signal: AbortSignal): Promise<Response> {
  const response = await fetch(`/api/agent/voice/${what}`, {
    method: "POST", body, signal, headers: typeof body === "string" ? { "Content-Type": "application/json" } : undefined,
  }).catch(() => {
    if (signal.aborted && signal.reason?.name !== "TimeoutError") signal.throwIfAborted();
    throw voiceProblem(what);
  });
  if (response.ok) return response;
  if (response.status === 401) {
    noticeSessionExpired();
    throw new ApiProblem("Your session has expired. Sign in again.");
  }
  const bodyProblem = await response.json().catch(() => null);
  throw voiceProblem(what, typeof bodyProblem?.error === "string" ? bodyProblem.error : undefined);
}
