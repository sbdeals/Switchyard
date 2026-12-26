import "server-only";
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

// Separate from the session cookie key. Bind each envelope to its purpose and
// destination so moving a saved credential cannot redirect it to a new host.
function key() {
  const secret = process.env.SWITCHYARD_SESSION_SECRET;
  if (!secret) throw new Error("AI secret storage is unavailable.");
  return createHmac("sha256", secret).update("switchyard/ai-secrets/v1").digest();
}

function associatedData(context: string) {
  return Buffer.from(JSON.stringify([process.env.DOKPLOY_URL ?? "", context]));
}

export function sealAiSecret(value: string, context: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  cipher.setAAD(associatedData(context));
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

export function openAiSecret(sealed: string, context: string): string {
  const payload = Buffer.from(sealed, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key(), payload.subarray(0, 12));
  decipher.setAAD(associatedData(context));
  decipher.setAuthTag(payload.subarray(12, 28));
  return Buffer.concat([decipher.update(payload.subarray(28)), decipher.final()]).toString("utf8");
}
