import { createHmac } from "node:crypto";
import { destination, postJSON } from "./network.js";

export function validateWebhookSecret(secret?: string) {
  if (secret && !secret.trim()) throw new Error("Invalid ALERT_WEBHOOK_SECRET");
  return secret || undefined;
}

export async function sendWebhook(url: string, body: unknown, secret?: string): Promise<void> {
  secret = validateWebhookSecret(secret);
  const payload = JSON.stringify(body);
  const headers: Record<string, string> = {};
  if (secret) {
    headers["X-Webhook-Signature"] = "sha256=" + createHmac("sha256", secret).update(payload).digest("hex");
  }
  await postJSON(destination(url, false), payload, headers, false, 5000);
}
