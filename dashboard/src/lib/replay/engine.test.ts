import { describe, expect, it } from "vitest";
import { focusService, interrupted, replayEvents, replayFrames, traceImpact } from "./engine";
import { exampleChapters, exampleReplay } from "./example";
import {
  FRAME_COUNT, REPLAY_RANGES, type Observation, type ReplayEdge, type ReplayGraph, type ReplayInput,
} from "./types";

function graph(ids: string[], edges: ReplayEdge[] = []): ReplayGraph {
  return {
    nodes: ids.map((id) => ({
      id, name: id, kind: "application", icon: "application", routes: 0, warnings: 0, remote: false,
    })),
    edges,
  };
}

const start = Date.UTC(2026, 4, 15);
const minute = 60_000;
const input: ReplayInput = {
  ...graph(["api"]), range: "1h", until: start + REPLAY_RANGES["1h"], observations: [], deploys: [],
};
function observation(ts: number, patch: Partial<Observation> = {}): Observation {
  return {
    id: "api", ts, health: "running", running: 2, total: 2, cpu: null, memory: null, errors: null, samples: 1,
    ...patch,
  };
}

describe("replay intervals", () => {
  it.each(["30m", "1h", "6h"] as const)("matches the store's open-left, closed-right %s frames", (range) => {
    const until = start + REPLAY_RANGES[range];
    const width = REPLAY_RANGES[range] / FRAME_COUNT;
    const times = [start, start + 1, start + width, start + width + 1, until, until + 1, NaN];
    const frames = replayFrames({
      ...input, range, until,
      observations: [...times.map((ts) => observation(ts)), observation(until, { id: "hidden" })],
      deploys: [
        ...times.map((ts) => ({ id: "api", ts, mark: "started" as const })),
        { id: "hidden", ts: until, mark: "failed" },
      ],
    });
    expect(frames).toHaveLength(FRAME_COUNT);
    expect(frames[0]).toMatchObject({ index: 0, start, end: start + width });
    expect(frames.at(-1)?.end).toBe(until);
    expect(frames.flatMap((frame) => [...frame.readings.keys()])).toEqual(Array(FRAME_COUNT).fill("api"));
    const rows = frames.map(({ readings }) => readings.get("api")!);
    expect(rows.map(({ samples }) => samples)).toEqual([2, 1, ...Array(FRAME_COUNT - 3).fill(0), 1]);
    expect(rows.map(({ deploys }) => deploys.length)).toEqual(rows.map(({ samples }) => samples));
    expect(rows[0].ts).toBe(start + width);
    expect(rows[1].ts).toBe(start + width + 1);
    expect(rows.at(-1)?.ts).toBe(until);
    expect(rows[2]).toMatchObject({ health: "unknown", running: null, total: null, samples: 0 });
  });

  it("uses the latest worst replica reading, independent peaks and nullable error sums in any input order", () => {
    const observations = [
      observation(start + 1, { health: "degraded", running: 1, total: 3, cpu: 181, errors: 2, samples: 3 }),
      observation(start + 2, { health: "degraded", running: 2, total: 4, cpu: 36 }),
      observation(start + 3, { memory: 91, errors: 4 }),
      observation(start + minute + 1, { errors: 0 }),
      observation(start + 2 * minute + 1),
    ];
    const frames = replayFrames({ ...input, observations });
    expect(frames).toEqual(replayFrames({ ...input, observations: [...observations].reverse() }));
    expect(frames[0].readings.get("api")).toMatchObject({
      health: "degraded", ts: start + 2, running: 2, total: 4, cpu: 181, memory: 91, errors: 6, samples: 5,
    });
    expect(frames[1].readings.get("api")?.errors).toBe(0);
    expect(frames[2].readings.get("api")?.errors).toBeNull();
  });

  it("keeps build verdicts separate from runtime evidence, even with out-of-order deployments", () => {
    const frames = replayFrames({
      ...input, observations: [observation(start + minute + 1)],
      deploys: [
        { id: "api", ts: start + minute + 2, mark: "failed" },
        { id: "api", ts: start + 1, mark: "succeeded" },
        { id: "api", ts: start + minute + 1, mark: "started" },
      ],
    });
    expect(frames[0].readings.get("api")).toMatchObject({ severity: "unknown", health: "unknown" });
    expect(frames[1].readings.get("api")).toMatchObject({ severity: "danger", health: "running" });
    expect(frames[1].readings.get("api")?.deploys.map((d) => d.mark)).toEqual(["started", "failed"]);
    expect(replayEvents(frames).filter((e) => e.title.startsWith("Deploy")).map((e) => [e.title, e.severity])).toEqual([
      ["Deploy failed", "danger"], ["Deploy started", "unknown"], ["Deploy completed", "unknown"],
    ]);
    expect(interrupted(frames[1])).toEqual(new Set());
    expect(frames[2].severity).toBe("unknown");
  });

  it.each([
    ["not-running", 0, 1, "not-running", "danger"],
    ["scaled", 0, 0, "scaled", "unknown"],
    ["checking", 0, 1, "checking", "warn"],
    ["degraded", 1, 2, "degraded", "warn"],
    ["running", 0, 1, "not-running", "danger"],
    ["running", 1, 0, "degraded", "warn"],
    ["running", null, null, "unknown", "unknown"],
    ["running", 2, 2, "running", "ok"],
  ] as const)("keeps deploy completion neutral alongside %s (%s/%s)", (health, running, total, expected, severity) => {
    const frames = replayFrames({
      ...input, observations: [observation(start + 1, { health, running, total })],
      deploys: [{ id: "api", ts: start + 2, mark: "succeeded" }],
    });
    expect(frames[0].readings.get("api")).toMatchObject({ health: expected, running, total });
    expect(frames[0].severity).toBe(severity);
    expect(replayEvents(frames).filter((e) => e.title.startsWith("Deploy"))).toEqual([
      { id: "api", ts: start + 2, index: 0, title: "Deploy completed", severity: "unknown" },
    ]);
  });

  it("focuses on missing replicas and seeds impact only from interruptions", () => {
    const states = ["unknown", "scaled", "running", "checking", "degraded", "not-running"] as const;
    const [frame] = replayFrames({
      ...input, ...graph([...states]),
      observations: states.map((health) => observation(start + 1, {
        id: health, health, running: health === "running" ? 2 : 0, total: health === "scaled" ? 0 : 2,
      })),
    });
    expect(frame.severity).toBe("danger");
    expect(focusService(frame)).toBe("not-running");
    expect(interrupted(frame)).toEqual(new Set(["degraded", "not-running"]));
    expect(focusService(replayFrames({ ...input, nodes: [] })[0])).toBe("");
  });

  it("reports the onset of pressure and errors once per consecutive run, without a recovery across a gap", () => {
    const samples: Partial<Observation>[] = [
      { memory: 89.9 }, { memory: 90, errors: 1 }, { memory: 98, errors: 2 },
      { health: "not-running" }, { health: "unknown" }, { health: "running" },
      { health: "degraded" }, { health: "running" }, { errors: 3 },
    ];
    const frames = replayFrames({
      ...input, observations: samples.map((patch, index) => observation(start + minute * index + 1, patch)),
    });
    expect(frames.slice(0, 4).map(({ severity }) => severity)).toEqual(["ok", "warn", "warn", "danger"]);
    const events = replayEvents(frames);
    expect(events.filter((e) => e.title === "Running").map((e) => e.index)).toEqual([7]);
    expect(events.filter((e) => e.title.includes("error")).map((e) => e.index)).toEqual([8, 1]);
    expect(events.filter((e) => e.title.includes("Memory")).map((e) => e.index)).toEqual([1]);
  });
});

describe("reverse dependency impact", () => {
  const reference = (source: string, target: string): ReplayEdge => ({ source, target, kind: "reference" });

  it("prefers a complete reference path to a shorter hint, with hints optional across multiple hops", () => {
    const wiring = graph(["shop", "api", "db", "jobs", "cron", "analytics"], [
      { source: "shop", target: "db", kind: "inferred" },
      reference("shop", "api"), reference("api", "db"),
      { source: "jobs", target: "api", kind: "inferred" }, reference("cron", "jobs"),
      { source: "analytics", target: "shop", kind: "inferred" },
    ]);
    const roots = new Set(["db"]);
    const paths = traceImpact(wiring, roots);
    expect(paths.get("shop")).toEqual({ ids: ["shop", "api", "db"], inferred: false });
    expect(paths.get("cron")).toEqual({ ids: ["cron", "jobs", "api", "db"], inferred: true });
    expect(paths.get("analytics")).toEqual({ ids: ["analytics", "shop", "api", "db"], inferred: true });
    expect([...traceImpact(wiring, roots, false).keys()].sort()).toEqual(["api", "shop"]);
    expect(traceImpact(wiring, new Set(["analytics"])).size).toBe(0);
  });

  it("terminates at the closest root despite cycles, duplicate edges, off-scope nodes and opaque IDs", () => {
    const wiring = graph(["__proto__", "db", "cache", "api", "isolated"], [
      reference("api", "db"), reference("__proto__", "api"), reference("api", "__proto__"),
      reference("cache", "db"), reference("__proto__", "cache"), reference("__proto__", "cache"),
      reference("db", "db"), reference("isolated", "hidden"), reference("hidden", "db"),
    ]);
    expect(traceImpact(wiring, new Set(["db", "cache", "hidden"]))).toEqual(new Map([
      ["api", { ids: ["api", "db"], inferred: false }],
      ["__proto__", { ids: ["__proto__", "cache"], inferred: false }],
    ]));
    expect(traceImpact(wiring, new Set())).toEqual(new Map());
  });

  it("replays the guided incident through the same engine and clears projected impact on recovery", () => {
    const frames = replayFrames(exampleReplay);
    const [, pressure, offline, recovery] = exampleChapters;
    expect(frames[pressure.index].severity).toBe("warn");
    const outage = frames[offline.index];
    expect(focusService(outage)).toBe(offline.id);
    const affected = traceImpact(exampleReplay, interrupted(outage));
    expect(affected.get("storefront")).toEqual({ ids: ["storefront", "api", "postgres"], inferred: false });
    expect(affected.size).toBe(3);
    expect(interrupted(frames[recovery.index]).size).toBe(0);
    expect(frames[recovery.index].severity).toBe("ok");
  });
});
