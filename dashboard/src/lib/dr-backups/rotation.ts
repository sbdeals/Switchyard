import "server-only";
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { recoveryKey } from "./audit";
import type { Rotation, RotationInput } from "./types";
import { check, checksumMatches, fields, RecoveryError } from "./validation";

interface WrappedKey {
  version: number;
  envelope: string;
}

export interface KeyRing {
  status: Rotation;
  active: WrappedKey;
  alternate?: WrappedKey;
}

export function parseRotation(value: unknown): RotationInput {
  fields(value, ["name", "action"]);
  const { name, action } = value;
  check(typeof name === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(name),
    "Use a key name of 2 to 64 uppercase letters, digits and underscores, starting with a letter.");
  check(action === "generate" || action === "dual-key" || action === "verify" ||
    action === "cutover" || action === "revoke", "Unknown key rotation step.");
  return { name, action };
}

// Keep raw key bytes out of the state document, even while updating it. The
// scope, name and version bind an envelope to exactly one slot in the vault.
function generate(scope: string, name: string, version: number): WrappedKey {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", recoveryKey(scope, "wrap"), iv);
  cipher.setAAD(Buffer.from(`${name}:${version}`));
  const key = randomBytes(32);
  try {
    const body = Buffer.concat([cipher.update(key), cipher.final()]);
    return { version, envelope: Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url") };
  } finally {
    key.fill(0);
  }
}

function mac(scope: string, name: string, slot: WrappedKey, data: Uint8Array): string {
  let key: Buffer | undefined;
  try {
    const sealed = Buffer.from(slot.envelope, "base64url");
    const cipher = createDecipheriv("aes-256-gcm", recoveryKey(scope, "wrap"), sealed.subarray(0, 12), { authTagLength: 16 });
    cipher.setAAD(Buffer.from(`${name}:${slot.version}`));
    cipher.setAuthTag(sealed.subarray(12, 28));
    key = cipher.update(sealed.subarray(28));
    cipher.final();
    return createHmac("sha256", key).update(data).digest("hex");
  } catch {
    // Keep the failure auditable without propagating provider diagnostics.
    throw new RecoveryError("Signing key unavailable.");
  } finally {
    key?.fill(0);
  }
}

export function sign(scope: string, ring: KeyRing, data: Uint8Array) {
  return mac(scope, ring.status.name, ring.active, data);
}

export function verify(scope: string, ring: KeyRing, data: Uint8Array, signature: string) {
  if (checksumMatches(sign(scope, ring, data), signature)) return true;
  return ring.status.stage !== "generated" && !!ring.alternate &&
    checksumMatches(mac(scope, ring.status.name, ring.alternate, data), signature);
}

export function advance(scope: string, current: KeyRing | undefined, { name, action }: RotationInput): KeyRing {
  const message = "This key is not ready for that step. Refresh and check the current stage.";
  const updatedAt = new Date().toISOString();
  if (action === "generate") {
    check(!current || current.status.stage === "revoked", message);
    const active = current?.active ?? generate(scope, name, 1);
    return {
      status: { name, stage: "generated", activeVersion: active.version, updatedAt },
      active, alternate: generate(scope, name, active.version + 1),
    };
  }
  check(current?.alternate, message);
  const { status, active, alternate } = current;
  const expected = status.stage === "cutover" ? active.version - 1 : active.version + 1;
  check(status.name === name && status.activeVersion === active.version && alternate.version === expected, message);
  if (action === "dual-key") {
    check(status.stage === "generated", message);
    return { ...current, status: { ...status, stage: "dual-key", updatedAt } };
  }
  if (action === "verify" || action === "cutover") {
    check(status.stage === (action === "verify" ? "dual-key" : "verified"), message);
    // Check the staged key again at cutover, as verification was a separate request.
    const challenge = randomBytes(32);
    const candidate = mac(scope, name, alternate, challenge);
    check(!checksumMatches(candidate, sign(scope, current, challenge)) &&
      verify(scope, current, challenge, candidate), "Could not verify the new signing key.");
    if (action === "verify") return { ...current, status: { ...status, stage: "verified", updatedAt } };
    return {
      status: { ...status, stage: "cutover", activeVersion: alternate.version, updatedAt },
      active: alternate, alternate: active,
    };
  }
  check(action === "revoke" && status.stage === "cutover", message);
  // Never drop the fallback until the replacement still signs successfully.
  sign(scope, current, randomBytes(32));
  return { status: { ...status, stage: "revoked", updatedAt }, active };
}
