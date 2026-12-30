import "server-only";
import { Refusal } from "../core/route";

const MODEL = "models/gemini-live-1";
const TOKENS = "https://generativelanguage.googleapis.com/v1beta/auth_tokens";
const UNAVAILABLE = "Gemini Live couldn't start a call. Try again in a moment.";

/** Accept just a short-lived token name. Even a malformed response must never send the key back. */
async function tokenName(response: Response, key: string): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const bytes = new Uint8Array(32_768);
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (size + value.length > bytes.length) return;
      bytes.set(value, size);
      size += value.length;
    }
    const name = JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)))?.name;
    if (typeof name === "string" && /^auth_tokens\/\S+$/.test(name) && !name.includes(key.trim())) return name;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** The browser has one minute to start one call. Omitting fieldMask locks the entire setup, including the absence of tools. */
export async function geminiLive(key: string, signal: AbortSignal): Promise<{ token: string; model: string }> {
  if (signal.aborted) throw new Refusal("Interrupted.", 499);
  if (!key.trim()) throw new Refusal("Add a Google API key for live voice in Settings.", 409);
  const now = Date.now();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  let status: number | undefined;
  try {
    const response = await fetch(TOKENS, {
      method: "POST", cache: "no-store", redirect: "error", signal: deadline,
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        uses: 1,
        newSessionExpireTime: new Date(now + 60_000).toISOString(),
        expireTime: new Date(now + 30 * 60_000).toISOString(),
        bidiGenerateContentSetup: {
          model: MODEL,
          generationConfig: { responseModalities: ["AUDIO"] },
          systemInstruction: { parts: [{ text: "Keep replies brief and conversational. You can only talk. You have no access to Switchyard, devices, files, tools or other conversations. Never claim to take actions or approve changes. For actions, ask the person to type in Talk." }] },
        },
      }),
    });
    status = response.status;
    if (response.ok) {
      const token = await tokenName(response, key);
      if (token && !deadline.aborted) return { token, model: MODEL };
    } else void response.body?.cancel().catch(() => {});
  } catch { /* Network and provider errors can include credentials. */ }
  if (signal.aborted) throw new Refusal("Interrupted.", 499);
  if (deadline.aborted) throw new Refusal("Gemini Live took too long to start the call. Try again.", 504);
  if (status === 429) throw new Refusal("Gemini Live has reached its limit. Check your Google quota or try again later.", 429);
  if (status === 400 || status === 401 || status === 403) {
    throw new Refusal("Google refused the call. Check your Google API key and access to Gemini Live.", 502);
  }
  throw new Refusal(UNAVAILABLE, 502);
}
