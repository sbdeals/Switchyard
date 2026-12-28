import { noAnswer, NOBODY_THERE } from "@/agent/lib/reach";
import { noticeSessionExpired } from "@/agent/lib/session-expiry";

/** What went wrong, in words the page can show. */
export class ApiProblem extends Error {
  /** `unanswered`: nobody was there. The same question may work in a moment. */
  constructor(message: string, readonly unanswered = false) { super(message); }
}

/** Fetch JSON from Switchyard itself. Throws an ApiProblem with a sentence for the person. A file as the body goes as it is. */
export async function api<T>(path: string, init?: { method?: string; body?: unknown; signal?: AbortSignal }): Promise<T> {
  let response: Response;
  const file = init?.body instanceof Blob ? init.body : undefined;
  try {
    response = await fetch(path, {
      method: init?.method ?? (init?.body === undefined ? "GET" : "POST"),
      headers: init?.body === undefined || file ? undefined : { "Content-Type": "application/json" },
      body: file ?? (init?.body === undefined ? undefined : JSON.stringify(init.body)),
      cache: "no-store",
      signal: init?.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    noAnswer();
    throw new ApiProblem(NOBODY_THERE, true);
  }
  if (response.status === 401) {
    noticeSessionExpired();
    throw new ApiProblem("Your session has expired. Sign in again.");
  }
  const body = (await response.json().catch(() => null)) as { error?: string } | null;
  // Without a word of ours, 502 and above come from a router in front that finds nobody here.
  if (!response.ok) throw new ApiProblem(body?.error ?? "That didn't work. Try again.", !body && response.status > 501);
  return body as T;
}

export const problemText = (error: unknown): string =>
  error instanceof Error && error.message ? error.message : "That didn't work. Try again.";
