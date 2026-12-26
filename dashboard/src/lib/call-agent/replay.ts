import "server-only";
import { createHash } from "node:crypto";
import { mutateReplay } from "./store";

const SKEW_SECONDS = 300;
const MAX_KEYS = 20_000;
const currentSecond = () => Math.floor(Date.now() / 1000);

// Each event describes one intake. Check both identifiers inside the same
// durable transaction, even if the operator changes the receiving org/agent.
export async function claimWebhook(
  provider: "twilio" | "sip",
  timestamp: string,
  nonce: string,
  callSid: string,
): Promise<boolean> {
  if (!/^\d{10}$/.test(timestamp) || !/^[A-Za-z0-9_-]{8,128}$/.test(nonce)) return false;
  // Stale signed payloads must not trigger disk writes or contend for the
  // global lock. Check again inside the transaction in case the writer waited.
  if (Math.abs(currentSecond() - Number(timestamp)) > SKEW_SECONDS) return false;
  const keys = [`nonce:${nonce}`, `sid:${callSid}`].map(value =>
    createHash("sha256").update(`${provider}:${value}`).digest("hex")
  );
  return mutateReplay("webhook", entries => {
    const now = currentSecond();
    if (Math.abs(now - Number(timestamp)) > SKEW_SECONDS) return false;
    if (keys.some(key => entries[key] >= now)) return false;
    for (const [key, expiry] of Object.entries(entries)) {
      if (expiry < now) delete entries[key];
    }
    // Never evict a live entry to make space. A future-dated event can
    // remain valid for twice the skew, inclusive of its last valid second.
    if (Object.keys(entries).length + keys.length > MAX_KEYS) return false;
    for (const key of keys) entries[key] = now + 2 * SKEW_SECONDS;
    return true;
  });
}
