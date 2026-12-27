import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getRecovery, RecoveryError, rotateSecret, signManaged } from "./index";
import { changeRecovery, readRecovery } from "./state";
import type { RotationAction } from "./types";

vi.mock("server-only", () => ({}));

const name = "STAGED_SIGNING";
let scope: string;
const rotate = (action: RotationAction) => rotateSecret(scope, { name, action });

beforeEach(async () => {
  scope = randomUUID();
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-only-private");
  vi.stubEnv("SWITCHYARD_STORE_URL", "");
  await rotate("generate");
  await rotate("dual-key");
});
afterEach(() => vi.unstubAllEnvs());

describe("rotation safety across separate requests", () => {
  it.each(["verify", "cutover", "revoke"] as const)(
    "retains both key slots and audits an unavailable replacement at %s", async action => {
      if (action !== "verify") await rotate("verify");
      if (action === "revoke") await rotate("cutover");
      const before = await getRecovery(scope);
      const field = action === "revoke" ? "active" : "alternate";
      await changeRecovery(scope, state => {
        state.keys[0][field]!.envelope = "unreadable-private-key";
      });
      await expect(rotate(action)).rejects.toThrow(RecoveryError);
      const after = await getRecovery(scope);
      expect(after.rotations).toEqual(before.rotations);
      expect(after.auditIntact).toBe(true);
      expect(after.audit[0]).toMatchObject({ action: "rotation." + action, outcome: "failure", metadata: {} });
      const ring = (await readRecovery(scope)).keys[0];
      expect(ring.alternate).toBeDefined();
      const response = JSON.stringify(after);
      expect(response).not.toContain(ring.active.envelope);
      expect(response).not.toContain(ring.alternate!.envelope);
    },
  );

  it("blocks cutover to a valid key from an earlier generation", async () => {
    const previous = (await readRecovery(scope)).keys[0].active;
    await rotate("verify");
    await rotate("cutover");
    await rotate("revoke");
    const data = Buffer.from("still signs");
    const signature = await signManaged(scope, name, data);
    await rotate("generate");
    await rotate("dual-key");
    await rotate("verify");
    await changeRecovery(scope, state => { state.keys[0].alternate = previous; });
    await expect(rotate("cutover")).rejects.toThrow(RecoveryError);
    expect(await signManaged(scope, name, data)).toBe(signature);
    expect((await getRecovery(scope)).rotations[0].activeVersion).toBe(2);
  });
});
