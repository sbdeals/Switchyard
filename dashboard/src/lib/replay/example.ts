import { FRAME_COUNT, REPLAY_RANGES, type Observation, type ReplayInput } from "./types";

// A fixed, fictional shop. Use the same minute summaries the collector returns
// so every step, including the gaps in task metrics, goes through normal replay.
const until = Date.UTC(2026, 4, 15, 16);
const start = until - REPLAY_RANGES["1h"];
const minute = (index: number) => start + index * 60_000;

function shopMinute(index: number): Observation[] {
  const ts = minute(index) + 50_000;
  const wave = Math.round(4 * Math.sin(index / 2) + 2 * Math.sin(index / 5));
  const offline = index >= 26 && index <= 31;
  const starting = index === 32;
  const pressure = [66, 73, 82, 89, 97, 99][index - 20];
  // One count per minute. The API and the receipt queue settle at different times.
  const apiErrors = [3, 18, 32, 47, 36, 25, 15, 7, 2][index - 26] ?? 0;
  const workerErrors = [1, 4, 8, 11, 12, 9, 7, 5, 3, 1][index - 27] ?? 0;

  return [
    {
      id: "storefront", ts, samples: 3, health: "running", running: 2, total: 2,
      cpu: 10 + wave, memory: 26 + Math.floor(wave / 2), errors: Math.floor(apiErrors / 4),
    },
    {
      id: "api", ts, samples: 3, health: "running", running: 2, total: 2,
      cpu: 22 + wave + apiErrors, memory: 45 + wave + Math.ceil(apiErrors / 3), errors: apiErrors,
    },
    {
      id: "worker", ts, samples: 3, health: "running", running: 1, total: 1,
      cpu: 14 - wave + (index >= 33 && index <= 37 ? 44 : 0),
      memory: 33 + wave + workerErrors, errors: workerErrors,
    },
    {
      id: "postgres", ts, samples: 3, total: 1, running: offline || starting ? 0 : 1,
      health: offline ? "not-running" : starting ? "checking" : "running",
      cpu: offline || starting ? null : pressure ? 78 + wave : 29 + wave,
      memory: offline || starting ? null : pressure ?? 54 + wave,
      errors: offline || starting ? null : 0,
    },
    {
      id: "redis", ts, samples: 3, health: "running", running: 1, total: 1,
      cpu: 8 - wave, memory: 22 + Math.ceil(workerErrors / 2), errors: 0,
    },
  ];
}

export const exampleReplay: ReplayInput = {
  range: "1h",
  until,
  nodes: [
    { id: "storefront", name: "Storefront", kind: "application", icon: "nginx", routes: 1, remote: false, warnings: 0 },
    { id: "api", name: "Orders API", kind: "application", icon: "node", routes: 0, remote: false, warnings: 0 },
    { id: "worker", name: "Receipt worker", kind: "application", icon: "python", routes: 0, remote: false, warnings: 0 },
    { id: "postgres", name: "Postgres", kind: "database", icon: "postgres", routes: 0, remote: false, warnings: 0 },
    { id: "redis", name: "Redis", kind: "database", icon: "redis", routes: 0, remote: false, warnings: 0 },
  ],
  edges: [
    { source: "storefront", target: "api", kind: "reference" },
    { source: "api", target: "postgres", kind: "reference" },
    { source: "api", target: "redis", kind: "reference" },
    { source: "worker", target: "postgres", kind: "reference" },
    { source: "worker", target: "redis", kind: "inferred" },
  ],
  observations: Array.from({ length: FRAME_COUNT }, (_, index) => shopMinute(index)).flat(),
  deploys: [
    { id: "api", ts: minute(10) + 20_000, mark: "queued" },
    { id: "api", ts: minute(10) + 28_000, mark: "started" },
    { id: "api", ts: minute(12) + 14_000, mark: "succeeded" },
  ],
};

export const exampleChapters: { index: number; id: string; title: string; detail: string }[] = [
  {
    index: 12, id: "api", title: "New release",
    detail: "The Orders API deployment completes. Both copies are running and the shop shows no errors.",
  },
  {
    index: 24, id: "postgres", title: "Memory climbs",
    detail: "Postgres reaches 97% of its memory limit. Step back to see when the rise began.",
  },
  {
    index: 28, id: "postgres", title: "Database offline",
    detail: "Postgres has stopped. Trace the path to Storefront through Orders API. Both apps are running but logging errors.",
  },
  {
    index: 39, id: "worker", title: "Recovery",
    detail: "Postgres is running again. The receipt worker was the last to log errors. Check a recent order and its receipt.",
  },
];
