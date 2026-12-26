import { describe, expect, it } from "vitest";
import { buildJourneys, compareGains, project, summarize } from "./analysis";
import type { FlowEvent } from "./types";

const event = (id: string, stage: string, at: number): FlowEvent => ({ id, stage, at });
const pair = { from: "A", to: "B" };
const records = [
  event("loop", "A", 0), event("loop", "B", 8), event("loop", "A", 12), event("loop", "B", 26),
  event("short", "A", 1), event("short", "B", 11),
  event("long", "A", 10), event("long", "B", 26),
  event("reverse", "B", 30), event("reverse", "A", 70),
];

describe("Flowprint journey discovery", () => {
  it("keeps singletons, groups interleaved cases and orders ties stably without modifying input", () => {
    const events = [event("two", "C", 30), event("one", "B", 5), event("two", "A", 10), event("two", "B", 10)];
    const original = structuredClone(events);
    expect(buildJourneys(events)).toEqual([
      { id: "two", duration: 20, repeated: false, events: [original[2], original[3], original[0]] },
      { id: "one", duration: 0, repeated: false, events: [original[1]] },
    ]);
    expect(events).toEqual(original);
  });

  it("ranks exact routes by frequency and directed handoffs by total elapsed time", () => {
    const journeys = buildJourneys(records);
    const original = structuredClone(journeys);
    const stats = summarize(journeys, 10);
    expect(stats).toMatchObject({ onTime: 1, median: 21, repeated: 1 });
    expect(stats.routes).toEqual([
      { stages: ["A", "B"], journeys: [original[1], original[2]], median: 13 },
      { stages: ["A", "B", "A", "B"], journeys: [original[0]], median: 26 },
      { stages: ["B", "A"], journeys: [original[3]], median: 40 },
    ]);
    expect(stats.handoffs).toEqual([
      { ...pair, count: 4, cases: 3, total: 48, median: 12 },
      { from: "B", to: "A", count: 2, cases: 2, total: 44, median: 22 },
    ]);
    expect(journeys).toEqual(original);
  });

  it("does not combine adversarial labels or IDs into one path", () => {
    const stats = summarize(buildJourneys([
      event("__proto__", "A,B", 0), event("__proto__", "C", 2),
      event("constructor", "A", 0), event("constructor", "B,C", 2),
      event("toString", "constructor", 0), event("toString", "__proto__", 3),
    ]), 2);
    expect(stats.routes).toHaveLength(3);
    expect(stats.handoffs).toHaveLength(3);
    expect(stats.onTime).toBe(2);
    expect(stats.median).toBe(2);
  });

  it("returns finite neutral results for an empty cohort", () => {
    expect(summarize([], 10)).toEqual({ journeys: [], routes: [], handoffs: [], median: 0, repeated: 0, onTime: 0 });
    expect(project([], pair, 50, 10)).toEqual({ affected: 0, saved: 0, rescued: 0, median: 0, onTime: 0 });
  });
});

describe("Flowprint handoff projections", () => {
  it("shortens every matching interval, credits each case once and keeps the opposite direction intact", () => {
    const journeys = buildJourneys(records);
    const original = structuredClone(journeys);
    // The four spans move from [26, 10, 16, 40] to [15, 5, 8, 40].
    expect(project(journeys, pair, 50, 15)).toEqual({ saved: 24, affected: 3, rescued: 2, onTime: 3, median: 11.5 });
    expect(journeys).toEqual(original);
  });

  it("counts consecutive self-handoffs and ignores zero elapsed time in the affected count", () => {
    const journeys = buildJourneys([
      event("x", "A", 0), event("x", "A", 8), event("x", "A", 20),
      event("y", "A", 4), event("y", "A", 4),
    ]);
    const self = { from: "A", to: "A" };
    expect(summarize(journeys, 0).handoffs).toEqual([{ ...self, cases: 2, count: 3, total: 20, median: 8 }]);
    expect(project(journeys, self, 150, 0)).toEqual({ saved: 20, affected: 1, rescued: 1, onTime: 2, median: 0 });
  });

  it.each([0, -1, NaN, Infinity])("keeps the baseline for a cut of %s", (cut) => {
    expect(project(buildJourneys(records), pair, cut, 15)).toEqual({
      saved: 0, affected: 0, rescued: 0, onTime: 1, median: 21,
    });
  });

  it("cannot change cases missing the selected handoff or infer a shortcut between non-adjacent stages", () => {
    const journeys = buildJourneys([event("x", "A", 0), event("x", "C", 5), event("x", "B", 9), event("y", "A", 0)]);
    expect(project(journeys, pair, 100, 8)).toEqual({ saved: 0, affected: 0, rescued: 0, median: 4.5, onTime: 1 });
  });
});

it("identifies the exact rescued cases per handoff, combining multiple occurrences before testing the target", () => {
  const journeys = buildJourneys(records);
  for (const target of [0, 5, 15, 20, 100]) {
    const stats = summarize(journeys, target);
    for (const cut of [-10, 0, 25, 50, 100, 200, NaN]) {
      const gains = compareGains(stats, cut, target);
      for (const handoff of stats.handoffs) {
        const expected = journeys.filter((item) => project([item], handoff, cut, target).rescued);
        expect(gains.get(handoff)).toEqual(expected);
      }
    }
  }
});
