import { describe, expect, it } from "vitest";
import { buildJourneys, summarize } from "./analysis";
import { bikeShop, printShop } from "./demo";
import { layout } from "./layout";

describe("the journey map", () => {
  it.each([bikeShop, printShop])("conserves each visit and handoff for $name", ({ events }) => {
    const journeys = buildJourneys(events);
    const { ribbons, stations, height } = layout(journeys, summarize(journeys, 0).handoffs[0]);
    expect(stations.reduce((sum, node) => sum + node.count, 0)).toBe(events.length);
    expect(ribbons.reduce((sum, edge) => sum + edge.count, 0)).toBe(events.length - journeys.length);
    for (const node of stations) {
      expect(node.y).toBeGreaterThan(35);
      expect(node.y + node.height).toBeLessThan(height);
      for (const [a, b] of [["start", "y1"], ["end", "y2"]] as const) {
        let y = node.y;
        for (const link of ribbons.filter((edge) => edge[a] === node)) {
          expect(link[b]).toBeCloseTo(y);
          expect(link.end.step).toBe(link.start.step + 1);
          y += link.thickness;
        }
        expect(y).toBeLessThanOrEqual(node.y + node.height + 1e-8);
      }
    }
  });

  it("keeps the selected pair explicit among grouped low-volume labels", () => {
    const journeys = buildJourneys(Array.from({ length: 40 }, (_, i) =>
      [0, 1].map((at) => ({ id: String(i), stage: String((i + at) % 40), at }))).flat());
    const { stations, ribbons } = layout(journeys, { from: "38", to: "39" });
    expect(stations.length).toBeLessThanOrEqual(16);
    expect(ribbons.some(({ start, end }) => start.label === "38" && end.label === "39")).toBe(true);
    expect(ribbons.reduce((sum, link) => sum + link.count, 0)).toBe(40);
  });
});
