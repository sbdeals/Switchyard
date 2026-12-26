import { describe, expect, it } from "vitest";
import { evaluateFeatureFlag, evaluateFeatureFlags, validFlagKey } from "./feature-flags";

const flag = { key: "checkout.v2", enabled: true, percentage: 25, overrides: { prod: false, stage: true } };
const scope = { projectId: "shop", subject: "u-42" };

describe("project feature flags", () => {
  it("assigns stable, increasing cohorts scoped to the flag and project", () => {
    const cohort = (percentage: number, projectId = "shop", key = flag.key) =>
      Array.from({ length: 2000 }, (_, id) =>
        evaluateFeatureFlag({ ...flag, percentage, key }, { projectId, subject: String(id) }));
    const first = cohort(25);
    expect(first).toEqual(cohort(25));
    expect(first.filter(Boolean).length).toBeGreaterThan(400);
    expect(first.filter(Boolean).length).toBeLessThan(600);
    expect(first).not.toEqual(cohort(25, "another"));
    expect(first).not.toEqual(cohort(25, "shop", "cart"));
    const expanded = cohort(50);
    expect(first.every((on, i) => !on || expanded[i])).toBe(true);
    expect(cohort(0).some(Boolean)).toBe(false);
    expect(cohort(100).every(Boolean)).toBe(true);
  });

  it("honors overrides before percentage and the kill switch before everything", () => {
    const stage = { ...scope, environmentId: "stage" };
    expect(evaluateFeatureFlag({ ...flag, percentage: 0 }, stage)).toBe(true);
    expect(evaluateFeatureFlag({ ...flag, percentage: 100 }, { ...scope, environmentId: "prod" })).toBe(false);
    expect(evaluateFeatureFlag({ ...flag, enabled: false }, stage)).toBe(false);
    expect(evaluateFeatureFlag(flag, { projectId: "shop" }))
      .toBe(evaluateFeatureFlag(flag, { projectId: "shop", subject: "anonymous" }));
  });

  it("exports only evaluated booleans without subjects or rule definitions", () => {
    expect(evaluateFeatureFlags([flag, { ...flag, key: "off", enabled: false }], { ...scope, environmentId: "stage" }))
      .toEqual({ values: { "checkout.v2": true, off: false }, SWITCHYARD_FLAGS: '{"checkout.v2":true,"off":false}' });
    expect(evaluateFeatureFlags([], scope).SWITCHYARD_FLAGS).toBe("{}");
  });

  it("validates bounded keys safe to export", () => {
    expect(validFlagKey("Checkout-2026.desktop_v2")).toBe(true);
    for (const key of ["", "42", "bad key", "flag=on", "x".repeat(65), "__proto__", "prototype", "constructor"]) {
      expect(validFlagKey(key)).toBe(false);
    }
  });
});
