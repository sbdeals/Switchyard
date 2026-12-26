import { describe, expect, it } from "vitest";
import { exampleChapters, exampleReplay } from "./example";
import { FRAME_COUNT, REPLAY_RANGES } from "./types";

const { nodes, edges, observations, deploys, range, until } = exampleReplay;
const duration = REPLAY_RANGES[range];
const frameOf = (ts: number) => Math.ceil((ts - (until - duration)) / (duration / FRAME_COUNT)) - 1;
const reading = (index: number, id: string) =>
  observations.find((row) => frameOf(row.ts) === index && row.id === id);

describe("Replay example shop", () => {
  it("has one reading per service per minute, with no outside data", () => {
    expect(duration / FRAME_COUNT).toBe(60_000);
    const ids = new Set(nodes.map(({ id }) => id));
    expect(ids.size).toBe(5);
    expect(observations).toHaveLength(FRAME_COUNT * ids.size);
    for (let index = 0; index < FRAME_COUNT; index++) {
      const rows = observations.filter(({ ts }) => frameOf(ts) === index);
      expect(new Set(rows.map(({ id }) => id))).toEqual(ids);
      for (const row of rows) {
        expect(row.samples).toBe(3);
        if (row.cpu !== null) expect(row.cpu).toBeGreaterThanOrEqual(0);
        if (row.memory !== null) expect(row.memory).toBeGreaterThanOrEqual(0);
      }
    }
    for (const { source, target } of edges) {
      expect(ids.has(source) && ids.has(target)).toBe(true);
    }
  });

  it("links the public storefront to the database with references and labels the cache hint separately", () => {
    expect(nodes.filter((node) => node.routes > 0).map((node) => node.id)).toEqual(["storefront"]);
    expect(edges).toContainEqual({ source: "storefront", target: "api", kind: "reference" });
    expect(edges).toContainEqual({ source: "api", target: "postgres", kind: "reference" });
    expect(edges.filter((edge) => edge.kind === "inferred")).toEqual([
      { source: "worker", target: "redis", kind: "inferred" },
    ]);
  });

  it("backs every chapter with the evidence at that position", () => {
    const [release, pressure, outage, recovery] = exampleChapters;
    expect(deploys.map(({ mark }) => mark)).toEqual(["queued", "started", "succeeded"]);
    expect(deploys.at(-1)).toMatchObject({ id: release.id });
    expect(frameOf(deploys.at(-1)!.ts)).toBe(release.index);
    expect(reading(release.index, release.id)).toMatchObject({ running: 2, errors: 0 });
    expect(reading(pressure.index, pressure.id)).toMatchObject({ memory: 97, health: "running" });
    expect(reading(outage.index, outage.id)).toMatchObject({
      health: "not-running", running: 0, total: 1, cpu: null, memory: null, errors: null,
    });
    for (const id of ["api", "storefront", "worker"]) {
      const row = reading(outage.index, id);
      expect(row?.health).toBe("running");
      expect(row?.errors).toBeGreaterThan(0);
    }
    const errors = observations.filter(({ errors }) => errors && errors > 0);
    expect(errors.at(-1)?.id).toBe(recovery.id);
    for (const node of nodes) {
      expect(reading(recovery.index, node.id)).toMatchObject({ health: "running", errors: 0 });
    }
  });
});
