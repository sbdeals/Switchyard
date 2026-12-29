import { ApiProblem } from "@/agent/components/shell/api";
import { noticeSessionExpired } from "@/agent/lib/session-expiry";

const NO_ANSWER = "Voice doesn't answer. Try again in a few seconds.";

/** Sound to this Switchyard and back. It goes nowhere else. Throws an ApiProblem with a sentence for the person. */
export async function voiceCall(what: "hear" | "say", body: Blob | string | null, signal: AbortSignal): Promise<Response> {
  const response = await fetch(`/api/agent/voice/${what}`, {
    method: "POST", body, signal, headers: typeof body === "string" ? { "Content-Type": "application/json" } : undefined,
  }).catch(() => { throw new ApiProblem(NO_ANSWER); });
  if (response.ok) return response;
  if (response.status === 401) noticeSessionExpired();
  const { error } = (await response.json().catch(() => ({}))) as { error?: string };
  throw new ApiProblem(error ?? NO_ANSWER);
}
