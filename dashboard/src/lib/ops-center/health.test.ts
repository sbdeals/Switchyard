import { describe, expect, it } from "vitest";
import { dailyDigest, evaluateAlerts, healthCard, rootCause, type Telemetry } from "./health";
import { DEFAULT_BUDGETS } from "./model";

const base: Telemetry = {
  serviceId: "shop", name: "Shop", deployment: "done", runtime: "running",
  cpuPct: null, memoryPct: null, logs: [], traffic: [], checks: [], playbooks: [],
};
const card = (overrides: Partial<Telemetry> = {}) => healthCard({ ...base, ...overrides }, DEFAULT_BUDGETS);
const check = (at: number, ok: boolean, latencyMs = 100) => ({ serviceId: "shop", at, ok, latencyMs });

describe("health cards and fixed diagnoses", () => {
  it.each([
    ["OOMKilled", "memory"],
    ["FATAL: out of memory", "memory"],
    ["EADDRINUSE", "connection number"],
    ["port is already allocated", "connection number"],
    ["DNS lookup failed", "could not find"],
    ["ENOTFOUND", "could not find"],
    ["x509: certificate has expired", "certificate"],
    ["too many clients already", "connections"],
    ["Connection pool exhausted", "connections"],
  ])("translates %s without reflecting a log or secret", (failure, detail) => {
    const result = rootCause([`Bearer private-key ${failure} <script>`]);
    expect(result?.cause).toContain(detail);
    expect(result?.nextStep).toBeTruthy();
    expect(JSON.stringify(result)).not.toMatch(/private-key|script/);
  });

  it("does not infer that an unknown log is a failure", () => {
    expect(rootCause(["Hello!"])).toBeNull();
    expect(card()).toMatchObject({ health: "green", uptimePct: null, latencyMs: null, errorPct: null });
    expect(card({ runtime: undefined })).toMatchObject({ health: "amber", status: "Waiting for a check" });
  });

  it("uses current runtime evidence ahead of previous deploy results", () => {
    expect(card({ runtime: "not-running" })).toMatchObject({ health: "red", status: "Stopped" });
    expect(card({ deployment: "error" })).toMatchObject({ health: "amber", status: "Update failed" });
    expect(card({ runtime: "degraded" }).health).toBe("amber");
    expect(card({ runtime: "checking" }).health).toBe("amber");
    expect(card({ memoryPct: 91 }).status).toContain("Memory");
    expect(card({ cpuPct: 125 }).status).toContain("processor");
  });

  it("sorts check history, measures availability and uses only successful latency readings", () => {
    const broken = card({ checks: [check(2, false, 30000), check(1, true), check(3, false)] });
    expect(broken).toMatchObject({ health: "red", status: "Site checks failed", latencyMs: 100, checks: 3 });
    expect(broken.uptimePct).toBeCloseTo(100 / 3);
    expect(card({ checks: [check(1, false), check(2, true)] }).health).toBe("amber");
    expect(card({ checks: [check(1, true, 1300)] }).status).toBe("Slow responses");
    expect(card({ runtime: undefined, checks: [check(1, true)] })).toMatchObject({
      health: "amber", status: "Waiting for a check", uptimePct: 100,
    });
  });

  it.each(["running", "queued"])("keeps %s updates distinct from healthy old replicas", (deployment) => {
    expect(card({ deployment, checks: [check(1, true)] }).health).toBe("amber");
    expect(card({ deployment, runtime: "not-running" }).health).toBe("amber");
  });

  it("uses request counts as weights and ignores empty intervals", () => {
    const service = card({ traffic: [
      { total: 999, c5xx: 0, p95: 999 }, { total: 1, c5xx: 1, p95: 10 }, { total: 0, c5xx: 0, p95: 50_000 },
    ] });
    expect(service).toMatchObject({ health: "green", errorPct: 0.1, requests: 1000, latencyMs: 999 });
    expect(card({ traffic: [{ total: 5, c5xx: 1, p95: 12 }] })).toMatchObject({
      health: "red", status: "Requests failing", cause: expect.stringContaining("customers"),
    });
  });
});

describe("goals and digest", () => {
  const date = "2026-04-28";
  const failing = card({ checks: [check(1, false)], traffic: [{ total: 20, c5xx: 4, p95: 1100 }] });
  const alerts = evaluateAlerts([failing], DEFAULT_BUDGETS, date, []);
  it("evaluates all budgets independently and leaves missing values alone", () => {
    expect(alerts.map((a) => a.metric)).toEqual(["uptimePct", "latencyMs", "errorPct"]);
    expect(evaluateAlerts([card()], DEFAULT_BUDGETS, date, [])).toEqual([]);
    expect(evaluateAlerts([{ ...card(), ...DEFAULT_BUDGETS }], DEFAULT_BUDGETS, date, [])).toEqual([]);
  });
  it("acknowledges only the named goal for this day and threshold", () => {
    const acknowledged = [alerts[1].id];
    const seen = (day: string, latencyMs: number) => evaluateAlerts(
      [failing], { ...DEFAULT_BUDGETS, latencyMs }, day, acknowledged,
    ).filter((alert) => alert.acknowledged);
    expect(seen(date, 1000)).toHaveLength(1);
    expect(seen(date, 999)).toHaveLength(0);
    expect(seen("2026-04-29", 1000)).toHaveLength(0);
  });
  it("exports a dated summary, urgent items first, with text and Markdown", () => {
    const result = dailyDigest([{ ...card(), name: "Books" }, failing], alerts, date);
    expect(result.summary).toBe("1 working, 0 to review, 1 urgent. 3 unacknowledged alerts.");
    expect(result.markdown).toContain("# Daily service report for " + date);
    expect(result.markdown).toContain("## Service goals");
    expect(result.text).not.toMatch(/#/);
    expect(result.text.indexOf("Shop")).toBeLessThan(result.text.indexOf("Books"));
    expect(result.text).toContain(failing.nextStep);
    expect(dailyDigest([], [], date).summary).toContain("No services");
  });
});
