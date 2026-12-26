import { describe, expect, it } from "vitest";
import { buildJourneys, project, summarize } from "./analysis";
import { mapCsv, parseCsvFile, suggestMapping } from "./csv";
import { bikeShop, printShop } from "./demo";
import { HOUR } from "./types";

describe("Flowprint examples", () => {
  it.each([bikeShop, printShop])("$name works through the ordinary CSV importer", (shop) => {
    const records = shop.events.map(({ id, stage, at }) => [id, stage, new Date(at).toISOString()].join(","));
    const file = parseCsvFile(["case_id,stage,timestamp", ...records].join("\r\n"));
    const imported = mapCsv(file, suggestMapping(file.columns));
    const summary = (events: typeof imported) => summarize(buildJourneys(events), shop.targetHours * HOUR);
    expect(summary(imported).handoffs).toEqual(summary(shop.events).handoffs);
  });

  it("reveals the parts delay and a measurable change at the 48-hour target", () => {
    const repairs = buildJourneys(bikeShop.events);
    const target = bikeShop.targetHours * HOUR;
    const stats = summarize(repairs, target);
    expect(repairs).toHaveLength(1248);
    expect(stats.routes).toHaveLength(12);
    expect(stats.handoffs[0]).toMatchObject({ from: "Parts ordered", to: "Workshop", cases: 489 });
    expect(stats.onTime).toBe(908);
    const result = project(repairs, stats.handoffs[0], 50, target);
    expect(result.rescued).toBe(216);
    expect(result.median).toBeLessThan(stats.median);
  });

  it("keeps second proofs visible as revisits and direct reprints as shorter paths", () => {
    const orders = buildJourneys(printShop.events);
    expect(orders).toHaveLength(640);
    expect(new Set(orders.map(({ events }) => events.length))).toEqual(new Set([3, 4, 6]));
    expect(orders.some(({ repeated }) => repeated)).toBe(true);
    expect(orders.every(({ events, repeated }) => repeated === (events.length === 6))).toBe(true);
  });
});
