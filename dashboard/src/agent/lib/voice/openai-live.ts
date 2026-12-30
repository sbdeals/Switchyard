import "server-only";
import { Refusal } from "../core/route";

const MAX_SDP = 64 * 1024;
const FAILED = "OpenAI couldn't start the voice call. Try again.";

/** Exactly the microphone and the events channel. In particular, never negotiate a camera. */
function audioOnly(sdp: unknown): sdp is string {
  if (typeof sdp !== "string" || sdp.length > MAX_SDP || Buffer.byteLength(sdp) > MAX_SDP) return false;
  if (!/^v=0\r?\n/.test(sdp) || /\r(?!\n)/.test(sdp) || sdp.includes("\0")) return false;
  const media = sdp.split(/\r?\n/).filter(line => /^\s*m\s*=/i.test(line));
  return media.length === 2 && media.some(line => line.startsWith("m=audio ")) && media.some(line => line.startsWith("m=application "));
}

/** Limit the decoded response even if the provider doesn't send a Content-Length. */
async function answerOf(response: Response, key: string): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const bytes = Buffer.alloc(2 * MAX_SDP);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > bytes.length) return;
      bytes.set(value, size);
      size += value.byteLength;
    }
    const answer = JSON.parse(bytes.toString("utf8", 0, size))?.transport;
    if (answer?.type === "webrtc" && audioOnly(answer.sdp) && !answer.sdp.includes(key)) return answer.sdp;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Exchange one offer for one answer. The browser never gets the project key or a session token. */
export async function openaiLive(key: string, sdp: string, signal: AbortSignal): Promise<{ sdp: string }> {
  if (signal.aborted) throw new Refusal("Interrupted.", 499);
  if (!key.trim()) throw new Refusal("Add an OpenAI API key for live voice in Settings.", 409);
  if (!audioOnly(sdp)) throw new Refusal("This voice call needs an audio-only WebRTC offer.");

  const timeout = AbortSignal.timeout(15_000);
  let status: number | undefined;
  try {
    // POST starts a billable session. No retry, redirects, tools or delegated model.
    const response = await fetch("https://api.openai.com/v1/live/sessions", {
      method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.any([signal, timeout]),
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        session: {
          model: "gpt-live-1.2", store: false,
          instructions: "You are an AI voice assistant for conversation only. Speak naturally and briefly. Stop and listen when interrupted. You have no access to Switchyard, computers, files, tools or other chats. Never delegate, approve changes, take actions or claim to have done so. For actions, ask the caller to type in Talk.",
          client: { data_channel: {
            allowed_client_events: ["session.close"],
            allowed_server_events: [{ type: "session.started" }, { type: "session.closed" }, { type: "error" }],
          } },
        },
        transport: { type: "webrtc", sdp },
      }),
    });
    status = response.status;
    if (response.ok) {
      const answer = await answerOf(response, key);
      if (!signal.aborted && !timeout.aborted && answer) return { sdp: answer };
    } else void response.body?.cancel().catch(() => {});
  } catch { /* Provider errors, malformed JSON and network exceptions may contain secrets. */ }
  if (signal.aborted) throw new Refusal("Interrupted.", 499);
  if (timeout.aborted) throw new Refusal("OpenAI took too long to start the voice call. Try again.", 504);
  if (status === 401 || status === 403) throw new Refusal("Check the OpenAI API key and its access to GPT-Live.", 502);
  if (status === 429) throw new Refusal("OpenAI's usage limit was reached. Check your quota or try again later.", 429);
  throw new Refusal(FAILED, 502);
}
