import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

/** A small computer: apps, their pages, and a Docker that says what happens. */
const lab = vi.hoisted(() => ({
  services: [] as Record<string, unknown>[], loads: 0,
  router: "dokploy-traefik", routerChecks: 0, routedThrough: new Set<string>(),
  pages: {} as Record<string, Record<string, unknown>>, asked: [] as { host: string; at: number }[], now: 0, most: 0, slow: 0,
  docker: null as import("node:stream").PassThrough | null, away: false, slowDocker: false, since: [] as unknown[],
  /** Of each container, and how long ago it wrote that. */
  logs: {} as Record<string, string>, quiet: {} as Record<string, number>, env: {} as Record<string, string[]>, limit: {} as Record<string, number>,
  tasks: {} as Record<string, object[]>, sick: [] as object[], paused: [] as object[], doors: [] as object[],
  dokploy: "there" as "there" | "away" | "hangs", walled: ["p1"], uptime: 100_000 as number | null, disk: { used: 20e9, total: 100e9 }, stops: 7, df: {} as object, added: 0, adding: 0,
  containers: [] as { Id?: string; State?: string }[], inspected: {} as Record<string, object>, use: {} as Record<string, number>,
  report: vi.fn<(about: { title: string; event: string; text: string }) => Promise<string | null>>(async () => null),
  atWork: [] as Work[], looks: 0, stopped: [] as { id: string; title: string; detail: string; again?: boolean }[], told: null as string | null, ended: true,
}));

/** Docker says the same as the list of apps, unless a test tells it something else. */
const howMany = vi.hoisted(() => (appName: string): number => {
  const { runtime } = lab.services.find((one) => one.appName === appName) as { runtime?: { running: number } };
  if (!runtime) throw new Error("Docker doesn't answer");
  return runtime.running;
});
vi.mock("dockerode", () => ({
  default: class {
    async getEvents({ since }: { since?: unknown }) { lab.since.push(since); if (lab.away) throw new Error("no Docker"); return (lab.docker = new PassThrough()); }
    async listContainers({ all, filters }: { all?: boolean; filters?: Record<string, string[]> } = {}) {
      if (filters?.name?.includes("dokploy-traefik")) {
        lab.routerChecks++;
        return lab.router ? [{ Id: "router", Names: [`/${lab.router}`], State: "running", Labels: {} }] : [];
      }
      if (lab.slowDocker && (filters?.health || filters?.status)) throw new Error("Docker didn't answer in time.");
      if (filters?.health) return lab.sick;
      if (filters?.status?.includes("paused")) return lab.paused;
      const [, stack] = /^com\.docker\.compose\.project=(.+)/.exec(filters?.label?.[0] ?? "") ?? [];
      if (stack && !lab.containers.length && howMany(stack)) return [{ Id: `${stack}-now`, Names: [`/${stack}-web-1`], State: "running", Labels: { "com.docker.compose.project": stack, "com.docker.compose.service": "web" } }];
      return all ? lab.containers : lab.containers.filter(({ State }) => State !== "exited");
    }
    async df() { lab.added++; if (lab.adding) await new Promise((resolve) => setTimeout(resolve, lab.adding)); return lab.df; }
    async listTasks({ filters: { service: [name] } }: { filters: { service: string[] } }) {
      return lab.tasks[name] ?? (howMany(name) ? [{ DesiredState: "running", Status: { State: "running", ContainerStatus: { ContainerID: `${name}-now` } } }] : []);
    }
    getContainer(id: string) {
      return {
        logs: async ({ timestamps }: { timestamps?: boolean }) => {
          const time = timestamps ? `${new Date(Date.now() - (lab.quiet[id] ?? 0)).toISOString()} ` : "";
          return Buffer.from(lab.logs[id]?.replace(/^/gm, time) ?? "");
        },
        inspect: async () => {
          if (id === "vanished") throw new Error("no such container");
          const Running = lab.containers.find(({ Id }) => Id === id)?.State !== "exited";
          return { Id: id, Config: { Env: lab.env[id] ?? [] }, HostConfig: { Memory: lab.limit[id] ?? 0 }, State: { Running, ExitCode: 0 }, RestartCount: 0, ...lab.inspected[id] };
        },
        stats: async () => ({ cpu_stats: { cpu_usage: {} }, precpu_stats: { cpu_usage: {} }, memory_stats: { usage: lab.use[id] ?? 0, stats: { inactive_file: 2 ** 30 } } }),
      };
    }
  },
}));
vi.mock("../dokploy", () => ({
  withSystemSession: (work: () => unknown) => work(), hasSystemCredentials: () => true,
  readMounts: async () => [],
  loadWorkspace: async () => {
    lab.loads++;
    if (lab.dokploy === "away") throw new TypeError("fetch failed");
    if (lab.dokploy === "hangs") await new Promise(() => {});
    return { services: structuredClone(lab.services), projects: [] };
  },
  generateHostFor: vi.fn(), notifyThrough: vi.fn(async () => ({ sent: false, reason: "none", again: false })), listNotifications: vi.fn(async () => []),
}));
vi.mock("../walls/state", () => ({ walledProjects: async () => lab.walled, openDoors: async () => lab.doors }));
vi.mock("../assistant/engine", () => ({ report: lab.report }));
vi.mock("../traefik-metrics", () => ({ startTraffic: () => {} }));
vi.mock("./machine", () => ({
  readMachine: async () => ({ cpu: { used: 0.2, cores: 4 }, memory: { used: 4 * 2 ** 30, total: 16 * 2 ** 30 }, disk: lab.disk, gpu: null, temperature: null, uptime: lab.uptime }),
  readDisk: async () => lab.disk,
  kernelStops: async () => lab.stops,
}));
vi.mock("../assistant/runaway", () => ({
  atWork: async () => { lab.looks++; return lab.atWork; },
  nameOf: ({ kind }: Work) => (kind === "job" ? "Claude Code" : null), inWorkspace: (path: string) => path.replace("/opt/data/workspace/", ""),
  stopRunaway: async ({ id }: Work, { title, detail, again }: { title: string; detail: (ended: boolean) => string; again: boolean }) => {
    lab.stopped.push({ id, title, detail: detail(lab.ended), ...(again && { again }) });
    if (lab.ended) lab.atWork = lab.atWork.filter((one) => one.id !== id);
    return { ended: lab.ended, conversationId: lab.told };
  },
}));
vi.mock("./page-check", () => ({
  checkPage: async ({ host }: { host: string }, options?: { router?: string }) => {
    if (options?.router) lab.routedThrough.add(options.router);
    lab.asked.push({ host, at: Date.now() });
    lab.most = Math.max(lab.most, ++lab.now);
    if (lab.slow) await new Promise((resolve) => setTimeout(resolve, lab.slow));
    lab.now--;
    return { url: `http://${host}`, title: null, said: null, certificateEnds: null, ms: 12, ...(lab.pages[host] ?? opens) };
  },
}));

import type { Work } from "../assistant/programs";
import { listActivity } from "../core/activity";
import { run } from "../core/db";
import { listNotifications, notifyThrough } from "../dokploy";
import { startJob } from "../core/jobs";
import { publish, subscribe } from "../core/live";
import { changeSettings } from "../core/settings";
import { forgetWorkspace } from "../gateway/workspace";
import { ignoreIncident, listIncidents } from "./incidents";
import { startWatch } from "./start";
import { watchTools } from "./tools";
import { taskOf } from "../pretend-task";
import { getYard } from "./yard";

const opens = vi.hoisted(() => ({ state: "opens", ok: true, status: 200, words: "opens" }));
const broken = { state: "broken", ok: false, status: 500, words: "answers with an error (500: a problem inside the app)", said: "Error: connect ECONNREFUSED db:5432 as admin:hunter2-long-secret" };
const silent = { state: "silent", ok: false, status: 502, words: "doesn't answer (502)" };
const unknown = { state: "unknown", ok: false, status: 404, words: "isn't reachable under this address" };
const running = { health: "running", running: 1, total: 1, desired: 1 };
const gone = { health: "not-running", running: 0, total: 1, desired: 1 };

const app = (id: string, change: Record<string, unknown> = {}) => ({
  kind: "application", id, name: id, appName: `${id}-x1`, projectId: "p1", projectName: "Home", environmentId: "e1", status: "done", env: "DATABASE_PASSWORD=hunter2-long-secret",
  mounts: [], ports: [], deployments: [], description: null, serverId: null, runtime: running,
  domains: [{ domainId: `d-${id}`, host: `${id}.localhost`, https: false, port: 80, path: "/", certificateType: "none", serviceName: null }], ...change,
});
const change = (id: string, news: Record<string, unknown>) => Object.assign(lab.services.find((one) => one.id === id)!, news);
const deployment = (status: string, finished: number | null = null) => ({
  deploymentId: `dep${finished}`, status, title: "", createdAt: new Date(Date.now()).toISOString(), startedAt: null, finishedAt: finished === null ? null : new Date(finished).toISOString(),
});

const turn = () => new Promise<void>((resolve) => { setImmediate(resolve); });
async function pass(seconds: number) {
  for (let left = seconds; left > 0; left -= 5) {
    await vi.advanceTimersByTimeAsync(Math.min(left, 5) * 1000);
    await turn();
  }
}
let nano = 0;
async function docker(Action: string, container: string, labels: Record<string, string>) {
  lab.docker!.write(`${JSON.stringify({ Type: "container", Action, Actor: { ID: container, Attributes: labels }, time: Math.floor(Date.now() / 1000), timeNano: Date.now() * 1e6 + 1000 * ++nano })}\n`);
  await turn();
  await vi.advanceTimersByTimeAsync(0);
}
const swarm = (id: string): Record<string, string> => { const { Names: [name], Labels } = taskOf(`${id}-x1`); return { ...Labels, name: name.slice(1) }; };
/** Its main process ends, and Docker starts it again five seconds later. */
async function crash(id: string, container: string, { code = "1", labels = swarm(id) }: { code?: string; labels?: Record<string, string> } = {}) {
  await docker("die", container, { ...labels, exitCode: code });
  await pass(5);
  await docker("start", `${container}+`, labels);
}

const incidents = () => listIncidents({ open: true }).map(({ kind, title }) => `${kind}: ${title}`);
const mended = () => listIncidents({ open: true }).map((incident) => !!incident.mended);
const newStart = () => {
  const now = Date.now();
  // It would set the clock back as well.
  vi.clearAllTimers();
  vi.setSystemTime(now);
  for (const name of ["__switchyardWatch", "__switchyardSeen", "__switchyardNotices", "__switchyardRoom"]) delete (globalThis as Record<string, unknown>)[name];
  (globalThis as { __switchyardLive?: Set<unknown> }).__switchyardLive?.clear();
  forgetWorkspace();
  startWatch();
};

beforeEach(async () => {
  lab.router = "dokploy-traefik";
  lab.routerChecks = 0;
  lab.routedThrough.clear();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: Date.UTC(2026, 11, 26, 8) });
  for (const table of ["incidents", "activity", "settings"]) run(`DELETE FROM ${table}`);
  Object.assign(lab, { services: [app("shop")], dokploy: "there", loads: 0, pages: {}, asked: [], now: 0, most: 0, slow: 0, away: false, slowDocker: false, since: [], logs: {}, quiet: {}, env: {}, limit: {}, tasks: {}, sick: [], paused: [], doors: [], walled: ["p1"], uptime: 100_000,
    disk: { used: 20e9, total: 100e9 }, stops: 7, df: {}, added: 0, adding: 0, containers: [], inspected: {}, use: {}, atWork: [], looks: 0, stopped: [], told: null, ended: true });
  lab.report.mockClear();
  changeSettings("assistant", { watch: true, timezone: "UTC" });
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });
const start = async () => { newStart(); await turn(); await pass(5); };
/** Switchyard works on something until the answer of this is called. */
const busy = (kind: "restore" | "walls", subject: string) => {
  let done = () => {};
  startJob({ kind, subject, title: "Something big" }, () => new Promise<void>((resolve) => { done = resolve; }));
  return () => done();
};
const restore = () => busy("restore", "everything");

describe("the yard", () => {
  it("knows who gets in through a port of this computer, whatever Dokploy has saved", async () => {
    lab.services = ["shop", "stack", "near", "free", "db"].map((id) => app(id, id === "shop" ? {} : { domains: [], kind: "compose" }));
    lab.doors = [{ id: "stack", port: 8080, here: false }, { id: "near", port: 81, here: true }, { id: "free", port: null, here: false }, { id: "shop", port: 82, here: false }];
    await start();
    const reach = async () => Object.fromEntries(Object.entries((await getYard()).health).map(([id, health]) => [id, health.reach]));
    expect(await reach()).toEqual({ shop: "home", stack: "home", near: "computer", free: "home", db: "inside" });
    vi.stubEnv("SWITCHYARD_HOST_IP", "203.0.113.7");
    expect(await reach()).toEqual({ shop: "public", stack: "public", near: "computer", free: "public", db: "inside" });
    vi.unstubAllEnvs();
  });

  it("answers from memory: page, who can open it, walls and the computer", async () => {
    lab.services = [
      app("shop"), app("blog", { domains: [{ domainId: "d", host: "blog.example.com", https: true, path: "/" }] }),
      app("worker", { domains: [] }), app("off", { status: "idle", runtime: { ...gone, total: 0, desired: 0 } }),
    ];
    lab.pages["blog.example.com"] = broken;
    await start();
    const { loads } = lab;
    const asked = lab.asked.length;
    const yard = await getYard();
    expect(yard).toMatchObject({
      health: {
        shop: { serviceId: "shop", reach: "computer", page: { url: "http://shop.localhost", ok: true, status: 200, ms: 12 } },
        blog: { reach: "public", page: { ok: false, status: 500, problem: "Its page answers with an error (500: a problem inside the app)." } },
        worker: { reach: "inside", page: null },
      },
      machine: { cpu: { used: 0.2, cores: 4 }, gpu: null }, walled: ["p1"], problems: [],
    });
    expect(yard.health.shop.page).not.toHaveProperty("problem");
    expect(yard.health.blog.page).not.toHaveProperty("settling");
    // Nobody asked the page of a stopped app, so nothing is said about it.
    expect(yard.health.off).toBeUndefined();
    expect([lab.loads, lab.asked.length]).toEqual([loads, asked]);
  });

  it("claims nothing before it has looked", async () => {
    newStart();
    expect(await getYard()).toEqual({ health: {}, walled: [], problems: [], ignored: [], machine: { cpu: null, memory: null, disk: null, gpu: null, temperature: null, uptime: null } });
  });

  it("tells an app that is still starting from a broken one", async () => {
    lab.services = [app("shop", { deployments: [deployment("done", Date.now())] })];
    lab.pages["shop.localhost"] = silent;
    await start();
    expect((await getYard()).health.shop.page).toMatchObject({ ok: false, settling: true });
    await pass(150);
    expect((await getYard()).health.shop.page).not.toHaveProperty("settling");
  });

  it("knows which trouble the owner doesn't want to hear about, until it is over", async () => {
    await start();
    lab.pages["shop.localhost"] = broken;
    await pass(90);
    ignoreIncident(listIncidents()[0].id);
    expect(await getYard()).toMatchObject({ problems: [], ignored: ["shop"] });
    delete lab.pages["shop.localhost"];
    await pass(30);
    expect(await getYard()).toMatchObject({ problems: [], ignored: [] });
  });
});

describe("a page", () => {
  it("skips page and certificate DNS when local ingress is off, then discovers the desktop router", async () => {
    lab.router = "";
    lab.services = Array.from({ length: 12 }, (_, i) => app(`app${i}`, {
      domains: [`app${i}.example.com`, `www.app${i}.example.com`].map((host) => ({ domainId: host, host, https: true, path: "/" })),
    }));
    await start();
    await pass(120);
    expect(lab.asked).toEqual([]);
    expect(lab.routerChecks).toBeGreaterThan(1);
    expect(lab.routerChecks).toBeLessThanOrEqual(10);
    expect(incidents()).toEqual([]);
    lab.router = "switchyard-traefik";
    await pass(65);
    expect(lab.asked.some(({ host }) => host === "app0.example.com")).toBe(true);
    expect(lab.asked.some(({ host }) => host === "www.app0.example.com")).toBe(true);
    expect([...lab.routedThrough]).toEqual(["switchyard-traefik"]);
  });

  it("is asked about every half minute, never twice at once, and at most six are asked at a time", async () => {
    lab.services = Array.from({ length: 9 }, (_, i) => app(`app${i}`, { domains: [`app${i}.example.com`, `www.app${i}.example.com`].map((host) => ({ domainId: host, host, https: true, path: "/" })) }));
    lab.slow = 4_000;
    await start();
    await pass(300);
    expect(lab.most).toBe(6);
    // The certificates of its other addresses are looked at rarely, and count, too.
    expect(lab.asked.filter(({ host }) => host === "www.app0.example.com")).toHaveLength(1);
    const times = lab.asked.filter(({ host }) => host === "app0.example.com").map(({ at }) => at);
    expect(times.length).toBeGreaterThanOrEqual(8);
    expect(times.length).toBeLessThanOrEqual(12);
    for (let i = 1; i < times.length; i++) expect(times[i] - times[i - 1]).toBeGreaterThan(4_000);
  });

  it("that worked and fails three times in a row is one incident, with what it said and without the password", async () => {
    await start();
    lab.pages["shop.localhost"] = broken;
    await pass(40);
    expect(incidents()).toEqual([]);
    await pass(90);
    expect(incidents()).toEqual(["page: “shop” doesn't show its page"]);
    expect(listIncidents()[0]).toMatchObject({ target: { kind: "application", id: "shop", name: "shop" }, detail: "http://shop.localhost answers with an error (500: a problem inside the app). Before, it opened. Probably: something it needs doesn't answer, usually its database." });
    await pass(600);
    expect(listIncidents()).toHaveLength(1);
    expect(lab.report).toHaveBeenCalledOnce();
    const { text } = lab.report.mock.calls[0][0];
    expect(text).toContain("ECONNREFUSED db:5432");
    expect(text).not.toContain("hunter2");
    expect((await getYard()).problems).toMatchObject([{ kind: "page", target: { id: "shop" } }]);

    delete lab.pages["shop.localhost"];
    await pass(30);
    expect(incidents()).toEqual([]);
    expect(listActivity().map(({ title }) => title)).toEqual(["“shop” opens again", "“shop” doesn't show its page"]);
  });

  it("tells the last words of the part that shows the page, not of the one that started last", async () => {
    const part = (name: string) => ({ Id: `cloud-${name}`, Names: [`/cloud-x1-${name}-1`], State: "running", Labels: { "com.docker.compose.project": "cloud-x1", "com.docker.compose.service": name } });
    lab.services = [app("cloud", { kind: "compose", domains: [{ domainId: "d", host: "cloud.localhost", https: false, port: 80, path: "/", serviceName: "web" }] })];
    lab.containers = [part("worker"), part("web")];
    Object.assign(lab.logs, { "cloud-worker": "job 4712 done", "cloud-web": "connect ECONNREFUSED 10.0.0.9:5432" });
    await start();
    lab.pages["cloud.localhost"] = silent;
    await pass(130);
    expect(listIncidents()[0].detail).toContain("Probably: something it needs doesn't answer, usually its database.");
    const { text } = lab.report.mock.calls[0][0];
    expect(text).toContain("ECONNREFUSED 10.0.0.9:5432");
    expect(text).toContain("Its part “web” answers at this address");
    expect(text).not.toContain("job 4712");
  });

  it("whose part of the app has ended says so, with the last words of that part", async () => {
    const part = (name: string, State: string) => ({ Id: `cloud-${name}`, Names: [`/cloud-x1-${name}-1`], State, Labels: { "com.docker.compose.project": "cloud-x1", "com.docker.compose.service": name } });
    lab.services = [app("cloud", { kind: "compose", composeType: "docker-compose", domains: [{ domainId: "d", host: "cloud.localhost", https: false, port: 80, path: "/", serviceName: "web" }] })];
    await start();
    const now = new Date().toISOString();
    lab.containers = [part("worker", "running"), part("web", "exited")];
    lab.inspected["cloud-web"] = { RestartCount: 0, HostConfig: { RestartPolicy: { Name: "no" } }, State: { Status: "exited", Running: false, ExitCode: 1, StartedAt: new Date(0).toISOString(), FinishedAt: now } };
    Object.assign(lab.logs, { "cloud-worker": "job 4712 done", "cloud-web": "connect ECONNREFUSED 10.0.0.9:5432" });
    change("cloud", { runtime: { health: "degraded", running: 1, total: 2, missing: ["web"] } });
    lab.pages["cloud.localhost"] = silent;
    await pass(130);
    expect(incidents()).toEqual(["page: “cloud” doesn't open"]);
    expect(listIncidents()[0].detail).toBe("http://cloud.localhost doesn't answer (502). Before, it opened. Its part “web” isn't running. It stops with an error (code 1). Probably: something it needs doesn't answer, usually its database.");
    const { text } = lab.report.mock.calls[0][0];
    expect(text).toContain("ECONNREFUSED 10.0.0.9:5432");
    expect(text).not.toContain("job 4712");
    expect(text).not.toContain("The app itself runs.");
  });

  it("isn't explained with what its app wrote long before", async () => {
    await start();
    lab.logs["shop-x1-now"] = "connect ECONNREFUSED 10.0.0.9:5432";
    lab.quiet["shop-x1-now"] = 3600_000;
    lab.pages["shop.localhost"] = silent;
    await pass(130);
    expect(listIncidents()[0].detail).toBe("http://shop.localhost doesn't answer (502). Before, it opened.");
    const { text } = lab.report.mock.calls[0][0];
    expect(text).toContain("ECONNREFUSED");
    expect(text).toMatch(/^The newest line in the log of shop is from December 26, 7:0\d AM\.$/m);
  });

  it("that recovers once and fails again is not over", async () => {
    await start();
    lab.pages["shop.localhost"] = silent;
    await pass(120);
    expect(incidents()).toHaveLength(1);
    const checks = lab.asked.length;
    delete lab.pages["shop.localhost"];
    while (lab.asked.length === checks) await vi.advanceTimersByTimeAsync(500);
    await turn();
    lab.pages["shop.localhost"] = silent;
    await pass(120);
    expect(listIncidents()).toHaveLength(1);
    expect(incidents()).toHaveLength(1);
  });

  it("that comes and goes is one problem from its first return on, until it has opened for half an hour", async () => {
    const goes = async (seconds: number) => { lab.pages["shop.localhost"] = silent; await pass(seconds); };
    const comes = async (seconds: number) => { delete lab.pages["shop.localhost"]; await pass(seconds); };
    await start();
    for (let round = 0; round < 8; round++) {
      await goes(180);
      await comes(60);
    }
    expect(listIncidents()).toHaveLength(2);
    expect(lab.report).toHaveBeenCalledTimes(2);
    expect(mended()).toEqual([true]);
    const problems = async () => (await watchTools.find(({ name }) => name === "open_problems")!.run({}, { actor: { kind: "assistant", name: "Friday" } } as never)).text;
    expect(await problems()).toBe("- “shop” doesn't open (began 27 min ago). It opens again. It is over once it has stayed like that for a while.");
    await goes(60);
    expect(mended()).toEqual([false]);
    expect(await problems()).toContain("- “shop” doesn't open (began 28 min ago): http://shop.localhost doesn't answer (502).");
    await comes(1500);
    expect(mended()).toEqual([true]);
    await start();
    await pass(1500);
    expect(mended()).toEqual([true]);
    await pass(400);
    expect(incidents()).toEqual([]);

    await pass(3600);
    await goes(180);
    await comes(30);
    expect(incidents()).toEqual([]);
    // Once more, but this time somebody does something about it.
    await goes(180);
    await comes(60);
    expect(mended()).toEqual([true]);
    change("shop", { deployments: [deployment("done", Date.now())] });
    await pass(90);
    expect(incidents()).toEqual([]);
    expect(listIncidents()).toHaveLength(4);
  });

  it.each(["away", "hangs"] as const)("that stops working while Dokploy is away is told all the same (%s)", async (how) => {
    lab.services = ["shop", "blog", "news"].map((id) => app(id));
    await start();
    lab.dokploy = how;
    const { loads } = lab;
    for (const id of ["shop", "blog", "news"]) lab.pages[`${id}.localhost`] = silent;
    lab.tasks["news-x1"] = [{ CreatedAt: new Date().toISOString(), DesiredState: "shutdown", Status: { State: "failed", Timestamp: new Date().toISOString(), ContainerStatus: { ExitCode: 1 } } }];
    await pass(90);
    expect(incidents()).toHaveLength(3);
    // One question for all of them is enough, and not again and again.
    expect(lab.loads - loads).toBeLessThan(25);
    const { detail } = listIncidents().find(({ target }) => target?.id === "news")!;
    expect(detail).toBe("http://news.localhost doesn't answer (502). Before, it opened. It isn't running. It stops with an error (code 1).");
    const text = await watchTools.find(({ name }) => name === "open_problems")!.run({}, { actor: { kind: "assistant", name: "Friday" } } as never);
    expect(text.text).not.toContain("UNKNOWN");
    await pass(120);
    expect((await watchTools.find(({ name }) => name === "open_problems")!.run({}, { actor: { kind: "assistant", name: "Friday" } } as never)).text)
      .toMatch(/^- Whether the apps run is UNKNOWN right now, because Dokploy doesn't answer\. The rest is what was known before\.\n/);
    lab.dokploy = "there";
    lab.pages = {};
    lab.tasks = {};
    await pass(60);
    expect(incidents()).toEqual([]);
  });

  it("that never worked is unfinished, not broken", async () => {
    lab.pages["shop.localhost"] = silent;
    await start();
    await pass(900);
    expect(listIncidents()).toEqual([]);
  });

  it("that worked before a restart of Switchyard still counts as one that worked", async () => {
    await start();
    lab.pages["shop.localhost"] = silent;
    await start();
    await pass(120);
    expect(incidents()).toEqual(["page: “shop” doesn't open"]);
    await start();
    await pass(120);
    expect(listIncidents()).toHaveLength(1);
    delete lab.pages["shop.localhost"];
    await start();
    await pass(60);
    expect(incidents()).toEqual([]);
  });

  it("may be away while its app is updated, but not for long after that", async () => {
    await start();
    change("shop", { status: "running", deployments: [deployment("running")] });
    publish({ type: "apps" });
    lab.pages["shop.localhost"] = silent;
    await pass(600);
    expect(listIncidents()).toEqual([]);
    change("shop", { status: "done", deployments: [deployment("done", Date.now())] });
    await pass(100);
    expect(listIncidents()).toEqual([]);
    await pass(100);
    expect(incidents()).toEqual(["page: “shop” doesn't open"]);
  });

  it("may be something else after an update, but not suddenly", async () => {
    const api = { state: "answers", ok: true, status: 404, words: "answers, but there is nothing at its start address (404)" };
    await start();
    change("shop", { deployments: [deployment("done", Date.now())] });
    lab.pages["shop.localhost"] = api;
    await pass(900);
    expect(listIncidents()).toEqual([]);
    expect((await getYard()).health.shop.page).toMatchObject({ ok: true, problem: "Its page answers, but there is nothing at its start address (404)." });

    delete lab.pages["shop.localhost"];
    await pass(60);
    lab.pages["shop.localhost"] = api;
    await pass(120);
    expect(incidents()).toEqual(["page: “shop” doesn't show its page"]);
  });

  it("of an app that is stopped or deleted doesn't concern anybody any more", async () => {
    await start();
    lab.pages["shop.localhost"] = silent;
    await pass(120);
    expect(incidents()).toHaveLength(1);
    change("shop", { status: "idle", runtime: { ...gone, total: 0, desired: 0 } });
    await pass(60);
    expect(incidents()).toEqual([]);
    const asked = lab.asked.length;
    await pass(120);
    expect(lab.asked).toHaveLength(asked);
    expect(listIncidents()).toHaveLength(1);
  });

  it("is asked at once and often after its app was started", async () => {
    await start();
    await pass(60);
    lab.asked = [];
    lab.pages["shop.localhost"] = silent;
    await docker("start", "c2", swarm("shop"));
    await pass(20);
    expect(lab.asked.length).toBeGreaterThanOrEqual(5);
  });

  it("is left alone while its app stands still to be copied, unless nobody wakes it again", async () => {
    await start();
    const freeze = async () => { lab.paused = [{ Id: "c1", ...taskOf("shop-x1") }]; lab.pages["shop.localhost"] = silent; await docker("pause", "c1", swarm("shop")); };
    await freeze();
    await pass(300);
    expect((await getYard()).health.shop).toMatchObject({ held: true, page: { ok: false } });
    const { text } = await watchTools.find(({ name }) => name === "open_problems")!.run({}, { actor: { kind: "assistant", name: "Friday" } } as never);
    expect(text).toBe("- shop: Its page doesn't answer (502). Part of it was frozen or stopped 5 min ago, probably to copy its saved data or to put it back. Leave it alone for now: if it doesn't go on by itself, Switchyard says so.");
    Object.assign(lab, { paused: [], pages: {} });
    await docker("unpause", "c1", swarm("shop"));
    await pass(120);
    expect(listIncidents()).toEqual([]);
    await freeze();
    await pass(720);
    expect(incidents()).toEqual(["page: “shop” doesn't open"]);
    expect(listIncidents()[0].detail).toBe("http://shop.localhost doesn't answer (502). Before, it opened. Part of the app was stopped and hasn't gone on since. Restarting the app brings it back.");
    Object.assign(lab, { paused: [], pages: {} });
    await pass(60);
    expect(incidents()).toEqual([]);
  });

  it("whose app stands still for too long is told on time, although Docker doesn't answer now and then", async () => {
    await start();
    lab.paused = [{ Id: "c1", ...taskOf("shop-x1") }];
    lab.pages["shop.localhost"] = silent;
    await docker("pause", "c1", swarm("shop"));
    for (let minute = 0; minute < 11; minute++) {
      await pass(30);
      lab.slowDocker = !lab.slowDocker;
      await pass(30);
    }
    expect(incidents()).toEqual(["page: “shop” doesn't open"]);
  });

  it("whose app somebody stopped a part of is told after a while, with the reason", async () => {
    changeSettings("assistant", { timezone: "America/New_York" });
    lab.services = [app("cloud", { kind: "compose", composeType: "docker-compose" })];
    await start();
    const web = { "com.docker.compose.project": "cloud-x1", "com.docker.compose.service": "web" };
    await docker("kill", "w1", { ...web, signal: "15" });
    await docker("die", "w1", { ...web, exitCode: "0" });
    lab.pages["cloud.localhost"] = unknown;
    await pass(400);
    expect(incidents()).toEqual([]);
    await pass(300);
    expect(incidents()).toEqual(["page: “cloud” doesn't open"]);
    expect(listIncidents()[0].detail).toBe("http://cloud.localhost isn't reachable under this address. Before, it opened. Part of the app was stopped and hasn't gone on since. Restarting the app brings it back.");
    // It will repeat this to the owner, whose clock shows something else than the log.
    expect(lab.report.mock.calls[0][0].text).toContain("Part of it was frozen or stopped on December 26, 3:00 AM and hasn't gone on since.");
    await docker("start", "w1", web);
    lab.pages = {};
    await pass(60);
    expect(incidents()).toEqual([]);
  });

  it("whose app is off for as long as Switchyard puts its saved data back is left alone all that time", async () => {
    lab.services = [app("cloud", { kind: "compose", composeType: "docker-compose" })];
    await start();
    const done = restore();
    const web = { "com.docker.compose.project": "cloud-x1", "com.docker.compose.service": "web" };
    await docker("kill", "w1", { ...web, signal: "15" });
    await docker("die", "w1", { ...web, exitCode: "0" });
    lab.pages["cloud.localhost"] = unknown;
    await pass(3600);
    expect(incidents()).toEqual([]);
    expect((await getYard()).health.cloud).toMatchObject({ held: true, page: { ok: false } });
    done();
    await pass(60);
    expect(incidents()).toEqual(["page: “cloud” doesn't open"]);
  });

  it("that only misses what is being put back is left alone as well, but not longer than that", async () => {
    await start();
    const done = restore();
    lab.pages["shop.localhost"] = broken;
    for (let i = 0; i < 20; i++) { await crash("shop", `c${i}`); await pass(20); }
    expect(incidents()).toEqual([]);
    done();
    await pass(30);
    expect(incidents()).toEqual(["page: “shop” doesn't show its page"]);
  });

  it("whose database moves behind a wall just now is left alone, but not the apps of other projects", async () => {
    lab.services = [app("shop"), app("diary", { projectId: "p2", projectName: "Private" })];
    await start();
    const done = busy("walls", "p1");
    lab.pages["shop.localhost"] = broken;
    for (let i = 0; i < 6; i++) { await crash("shop", `c${i}`); await crash("diary", `d${i}`); await pass(20); }
    expect(incidents()).toEqual(["crash: “diary” keeps stopping"]);
    done();
    await pass(30);
    expect(incidents()).toContain("page: “shop” doesn't show its page");
  });

  it("that worked for a while without that part has another reason", async () => {
    lab.services = [app("cloud", { kind: "compose", composeType: "docker-compose" })];
    await start();
    const worker = { "com.docker.compose.project": "cloud-x1", "com.docker.compose.service": "worker" };
    await docker("kill", "w1", { ...worker, signal: "15" });
    await docker("die", "w1", { ...worker, exitCode: "0" });
    await pass(900);
    lab.pages["cloud.localhost"] = broken;
    await pass(120);
    expect(listIncidents()[0].detail).toBe("http://cloud.localhost answers with an error (500: a problem inside the app). Before, it opened. Probably: something it needs doesn't answer, usually its database.");
    expect(lab.report.mock.calls[0][0].text).toContain("The app itself runs.");
  });

  it("reports one outage when a previously working router disappears from Docker without more DNS probes", async () => {
    lab.services = [app("shop"), app("blog")];
    await start();
    lab.router = "";
    const before = lab.asked.length;
    await pass(120);
    expect(lab.asked).toHaveLength(before);
    expect(incidents()).toEqual(["page: No page opens right now"]);
    expect((await getYard()).health.shop.page).toMatchObject({ ok: false, problem: "No address works right now." });
    lab.router = "dokploy-traefik";
    await pass(60);
    expect(incidents()).toEqual([]);
  });

  it("fails for all apps when the router is gone: one incident about the computer", async () => {
    lab.services = [app("shop"), app("blog")];
    await start();
    const none = { state: "no-router", ok: false, status: null, words: "can't be reached, because the router that all addresses go through isn't running" };
    lab.pages = { "shop.localhost": none, "blog.localhost": none };
    await pass(180);
    expect(incidents()).toEqual(["page: No page opens right now"]);
    expect((await getYard()).health.shop.page).toMatchObject({ ok: false, problem: "No address works right now." });
    lab.pages = {};
    await pass(60);
    expect(incidents()).toEqual([]);
  });

  it("isn't blamed right after the computer was switched on", async () => {
    await start();
    lab.uptime = 60;
    lab.pages["shop.localhost"] = silent;
    await pass(120);
    expect(listIncidents()).toEqual([]);
    lab.uptime = 400;
    await pass(60);
    expect(incidents()).toHaveLength(1);
  });
});

describe("a certificate", () => {
  const secure = { domains: [{ domainId: "d", host: "shop.example.com", https: true, path: "/" }, { domainId: "d2", host: "www.example.com", https: true, path: "/" }] };
  const days = (n: number) => Date.now() + n * 86_400_000;

  it("that ends within a week is an incident, for every address, until it is renewed", async () => {
    lab.services = [app("shop", secure)];
    lab.pages = { "shop.example.com": { ...opens, certificateEnds: days(60) }, "www.example.com": { ...opens, certificateEnds: days(5) - 60_000 } };
    await start();
    await pass(60);
    expect(incidents()).toEqual(["certificate: The certificate of www.example.com ends in 5 days"]);
    // Without trouble it is looked at a few times a day, with trouble it's looked at again soon.
    lab.pages["www.example.com"] = { ...opens, certificateEnds: days(90) };
    await pass(660);
    expect(incidents()).toEqual([]);
    expect(lab.asked.filter(({ host }) => host === "www.example.com")).toHaveLength(2);
    await pass(660);
    expect(lab.asked.filter(({ host }) => host === "www.example.com")).toHaveLength(2);
    // The address that people open is looked at all the time.
    lab.pages["shop.example.com"] = { ...opens, certificateEnds: days(0.4) };
    await pass(60);
    expect(incidents()).toEqual(["certificate: The certificate of shop.example.com ends within a day"]);
  });

  it("comes with what the router says about it, and not about the addresses of others", async () => {
    lab.services = [app("shop", secure), app("diary", { projectId: "p2", domains: [{ domainId: "d3", host: "diary.example.org", https: true, path: "/" }] })];
    lab.containers = [{ Id: "router", Names: ["/dokploy-traefik"], State: "running", Labels: {} }];
    lab.logs.router = ["Unable to obtain ACME certificate for domains shop.example.com: too many", "Unable to obtain ACME certificate for domains diary.example.org: no such host", "The ACME resolver is skipped: permissions too open", "Configuration loaded"].join("\n");
    lab.pages = { "shop.example.com": { ...opens, certificateEnds: days(2) } };
    await start();
    await pass(60);
    const { text } = lab.report.mock.calls[0][0];
    expect(text).toContain("for domains shop.example.com: too many");
    expect(text).toContain("The ACME resolver is skipped");
    expect(text).not.toMatch(/diary|Configuration loaded/);
  });

  it("of an address that is gone doesn't matter any more", async () => {
    lab.services = [app("shop", secure)];
    lab.pages = { "shop.example.com": { ...opens, certificateEnds: days(60) }, "www.example.com": { ...opens, certificateEnds: days(5) } };
    await start();
    await pass(60);
    expect(incidents()).toHaveLength(1);
    change("shop", { domains: secure.domains.slice(0, 1) });
    await pass(60);
    expect(incidents()).toEqual([]);
  });

  it("that has ended explains why the page only opens after a warning", async () => {
    lab.services = [app("shop", secure)];
    await start();
    lab.pages["shop.example.com"] = { state: "certificate", ok: false, status: 200, words: "opens only after a security warning, because its certificate has ended", certificateEnds: days(-1) };
    await pass(300);
    expect(incidents()).toEqual(["certificate: The certificate of shop.example.com has ended"]);
  });

  it("in trouble hides nothing else that is wrong with its app, also when the owner knows about it", async () => {
    lab.services = [app("shop", secure)];
    lab.pages = { "shop.example.com": { ...opens, certificateEnds: days(60) }, "www.example.com": { ...opens, certificateEnds: days(5) } };
    await start();
    await pass(60);
    ignoreIncident(listIncidents()[0].id);
    expect((await getYard()).ignored).toEqual([]);
    lab.pages["shop.example.com"] = broken;
    await pass(90);
    expect(incidents()).toEqual(["page: “shop” doesn't show its page"]);
    lab.pages["shop.example.com"] = { ...opens, certificateEnds: days(60) };
    await pass(60);
    expect(incidents()).toEqual([]);
    change("shop", { runtime: gone });
    await pass(120);
    expect(incidents()).toEqual(["crash: “shop” isn't running"]);
    change("shop", { runtime: running });
    await pass(420);
    expect(incidents()).toEqual([]);
    for (const container of ["c1", "c2", "c3"]) { await crash("shop", container); await pass(20); }
    expect(incidents()).toEqual(["crash: “shop” keeps stopping"]);
    // The certificate is still what it was.
    lab.pages["www.example.com"] = { ...opens, certificateEnds: days(90) };
    await pass(720);
    expect(listIncidents().filter(({ kind }) => kind === "certificate")).toMatchObject([{ title: expect.stringMatching(/^The certificate of www/), closedAt: expect.any(Number) }]);
  });
});

describe("an app that stops by itself", () => {
  it("once is a note, not an incident", async () => {
    await start();
    lab.pages["shop.localhost"] = opens;
    await crash("shop", "c1");
    await pass(300);
    expect(listIncidents()).toEqual([]);
    expect(listActivity()).toMatchObject([{ title: "“shop” stopped by itself", detail: "It stops with an error (code 1). It runs again.", target: { id: "shop" }, result: "failed", actor: { kind: "system" } }]);
  });

  it("three times in five minutes is one incident, with its last words and without the password", async () => {
    await start();
    for (const c of ["c1", "c2", "c3"]) lab.logs[c] = `starting ${c}\npassword authentication failed for "admin" with hunter2-long-secret and only-in-container-9`;
    lab.env.c3 = ["SESSION_TOKEN=only-in-container-9"];
    for (const c of ["c1", "c2"]) await crash("shop", c);
    expect(listIncidents()).toEqual([]);
    await crash("shop", "c3");
    await pass(5);
    expect(incidents()).toEqual(["crash: “shop” keeps stopping"]);
    expect(listIncidents()[0].detail).toBe("It stopped by itself 3 times in 5 minutes. It stops with an error (code 1). Probably: its database doesn't accept the password it uses.");
    const { text } = lab.report.mock.calls[0][0];
    expect(text).toContain("starting c3");
    expect(text).toMatch(/^On December 26, 8:00 AM it stopped\. It stops with an error \(code 1\)\.$/m);
    expect(text).toContain("<quoted from=");
    expect(text).not.toMatch(/hunter2|only-in-container/);

    await crash("shop", "c4");
    await pass(30);
    expect(listIncidents()).toHaveLength(1);
    expect(listIncidents()[0].detail).toContain("4 times");
    expect(lab.report).toHaveBeenCalledOnce();

    await pass(200);
    expect(incidents()).toHaveLength(1);
    await pass(150);
    expect(incidents()).toEqual([]);
    expect(listActivity()[0].title).toBe("“shop” stays on again");
  });

  it("isn't explained with what it wrote long before, either", async () => {
    await start();
    lab.logs.c1 = "connect ECONNREFUSED 10.0.0.9:5432";
    lab.quiet.c1 = 3600_000;
    for (let i = 0; i < 3; i++) await crash("shop", "c1");
    await pass(5);
    expect(listIncidents()[0].detail).toBe("It stopped by itself 3 times in 5 minutes. It stops with an error (code 1).");
  });

  it("every ten minutes is an incident as well", async () => {
    await start();
    for (const c of ["c1", "c2", "c3", "c4"]) { await crash("shop", c); await pass(600); }
    expect(listIncidents()).toEqual([]);
    await crash("shop", "c5");
    await pass(5);
    expect(incidents()).toEqual(["crash: “shop” keeps stopping"]);
    await pass(900);
    expect(incidents()).toHaveLength(1);
  });

  it("is told apart from one that somebody stops", async () => {
    await start();
    for (const c of ["c1", "c2", "c3", "c4"]) {
      await docker("kill", c, { ...swarm("shop"), signal: "15" });
      await crash("shop", c, { code: "143" });
      await pass(10);
    }
    await pass(300);
    expect(listIncidents()).toEqual([]);
    expect(listActivity()).toEqual([]);
  });

  it("isn't excused by a signal that only asked it to read its settings again", async () => {
    await start();
    await docker("kill", "c1", { ...swarm("shop"), signal: "1" });
    await pass(60);
    await crash("shop", "c1");
    await pass(20);
    expect(listActivity()).toMatchObject([{ title: "“shop” stopped by itself" }]);
  });

  it("is mended soon after somebody did something about it, even after many crashes", async () => {
    await start();
    for (const c of ["c1", "c2", "c3", "c4", "c5", "c6"]) await crash("shop", c);
    await pass(600);
    expect(incidents()).toEqual(["crash: “shop” keeps stopping"]);
    const told: unknown[] = [];
    subscribe((event) => { if (event.type === "incident") told.push(event.incident.mended); });
    expect(mended()).toEqual([false]);
    // A new version replaces the old one.
    for (const action of ["kill", "die"]) await docker(action, "c6+", swarm("shop"));
    await docker("start", "d1", swarm("shop"));
    await pass(60);
    expect(incidents()).toHaveLength(1);
    // Nobody has to look at it any more, unless it stops once again.
    expect(mended()).toEqual([true]);
    expect((await watchTools.find(({ name }) => name === "open_problems")!.run({}, { actor: { kind: "assistant", name: "Friday" } } as never)).text).toContain("It runs again. It is over once it has stayed like that for a while.");
    await pass(90);
    expect(mended()).toEqual([]);
    expect(told).toEqual([true, undefined]);
  });

  it("isn't told while somebody has just put a new version in its place, unless that one does it, too", async () => {
    await start();
    for (const c of ["c1", "c2"]) await crash("shop", c);
    // The list has just been read, so the next look isn't due yet.
    const { loads } = lab;
    while (lab.loads === loads) await vi.advanceTimersByTimeAsync(250);
    change("shop", { deployments: [deployment("running")] });
    await docker("die", "c3", { ...swarm("shop"), exitCode: "1" });
    await pass(8);
    expect(listIncidents()).toEqual([]);
    change("shop", { deployments: [deployment("done", Date.now())] });
    await docker("start", "d1", swarm("shop"));
    await pass(150);
    expect(listIncidents()).toEqual([]);
    for (const c of ["d1", "d2", "d3"]) await crash("shop", c);
    await pass(5);
    expect(incidents()).toEqual(["crash: “shop” keeps stopping"]);
  });

  it("isn't mended by a change that doesn't help", async () => {
    await start();
    for (const c of ["c1", "c2", "c3"]) await crash("shop", c);
    await pass(30);
    const update = async (container: string) => {
      for (const action of ["kill", "die"]) await docker(action, "c3+", swarm("shop"));
      await docker("start", container, swarm("shop"));
      await pass(15);
    };
    lab.pages["shop.localhost"] = broken;
    await update("d1");
    expect(mended()).toEqual([false]);
    lab.pages["shop.localhost"] = opens;
    await pass(30);
    expect(mended()).toEqual([true]);
    await crash("shop", "d1");
    await pass(5);
    expect(mended()).toEqual([false]);
    expect(incidents()).toEqual(["crash: “shop” keeps stopping"]);
  });

  it("because its own health check fails counts, although it is Docker that ends it", async () => {
    await start();
    const fail = async (c: string) => {
      await docker("health_status: unhealthy", c, swarm("shop"));
      await docker("kill", c, { ...swarm("shop"), signal: "15" });
      await crash("shop", c, { code: "143" });
    };
    await fail("c1");
    await pass(15);
    expect(listActivity()).toMatchObject([{ title: "“shop” stopped working", detail: "Its own health check failed, so it was stopped. It runs again." }]);
    await fail("c2");
    await fail("c3");
    await pass(5);
    expect(incidents()).toEqual(["crash: “shop” keeps stopping"]);
    expect(listIncidents()[0].detail).toBe("It stopped by itself 3 times in 5 minutes. Its own health check failed, so it was stopped.");
  });

  it("because it needed too much memory is an incident at once", async () => {
    lab.limit.c1 = 64 * 1024 * 1024;
    await start();
    await docker("oom", "c1", swarm("shop"));
    await crash("shop", "c1", { code: "137" });
    await pass(5);
    expect(incidents()).toEqual(["memory: “shop” ran out of memory"]);
    expect(listIncidents()[0].detail).toBe("It needed more than the 64 MB it may use, so the system stopped it.");
    for (const c of ["c2", "c3", "c4"]) { await docker("oom", c, swarm("shop")); await crash("shop", c, { code: "137" }); }
    await pass(60);
    expect(listIncidents()).toHaveLength(1);
    await pass(700);
    expect(incidents()).toEqual([]);
  });

  it("because it needed too much memory has no excuse right after an update either", async () => {
    await start();
    lab.pages["shop.localhost"] = silent;
    for (const action of ["kill", "die"]) await docker(action, "c0", swarm("shop"));
    await docker("start", "c1", swarm("shop"));
    await pass(15);
    await docker("oom", "c1", swarm("shop"));
    await crash("shop", "c1", { code: "137" });
    expect(incidents()).toEqual(["memory: “shop” ran out of memory"]);
  });

  it("while its first version is still being built is nothing at all", async () => {
    lab.services = [app("shop", { status: "running", deployments: [deployment("running")], runtime: { health: "not-running", running: 0, total: 0 } })];
    lab.pages["shop.localhost"] = silent;
    await start();
    await pass(1200);
    expect(listIncidents()).toEqual([]);
    expect(listActivity()).toEqual([]);
  });

  it("a few times until it finds what it needs, right after a change, is a note, unless it goes on", async () => {
    await start();
    const update = () => change("shop", { deployments: [deployment("done", Date.now())] });
    lab.pages["shop.localhost"] = silent;
    update();
    for (const c of ["c1", "c2", "c3", "c4"]) await crash("shop", c);
    await pass(30);
    // It found its feet.
    delete lab.pages["shop.localhost"];
    await pass(600);
    expect(listIncidents()).toEqual([]);
    expect(listActivity()).toMatchObject([{ title: "“shop” stopped by itself", detail: "It stops with an error (code 1). This happened 4 times. It runs again." }]);

    lab.pages["shop.localhost"] = silent;
    update();
    for (let i = 0; i < 5; i++) { await crash("shop", `d${i}`); await pass(10); }
    expect(incidents()).toEqual([]);
    for (let i = 5; i < 10; i++) { await crash("shop", `d${i}`); await pass(10); }
    expect(incidents()).toEqual(["crash: “shop” keeps stopping"]);
  });

  it("until something else was put in its place has stopped doing so: a note, unless that one does it, too", async () => {
    await start();
    // A version that can't work, and a moment later the one from before again.
    lab.pages["shop.localhost"] = silent;
    change("shop", { deployments: [deployment("done", Date.now())] });
    for (const c of ["c1", "c2", "c3", "c4"]) await crash("shop", c);
    change("shop", { deployments: [deployment("running")] });
    await pass(5);
    change("shop", { deployments: [deployment("done", Date.now())] });
    await docker("start", "d1", swarm("shop"));
    delete lab.pages["shop.localhost"];
    await pass(60);
    expect(listIncidents()).toEqual([]);
    expect(lab.report).not.toHaveBeenCalled();
    expect(listActivity()).toMatchObject([{ title: "“shop” stopped by itself", detail: "It stops with an error (code 1). This happened 4 times. It runs again." }]);
    await crash("shop", "d1");
    await pass(5);
    expect(incidents()).toEqual(["crash: “shop” keeps stopping"]);
  });

  it("gets no excuse for a change if it has worked since", async () => {
    lab.services = [app("shop"), app("worker", { domains: [] })];
    await start();
    // Its page opened: from now on it counts.
    change("shop", { deployments: [deployment("done", Date.now())] });
    await pass(15);
    for (const c of ["c1", "c2", "c3"]) await crash("shop", c);
    await pass(5);
    expect(incidents()).toEqual(["crash: “shop” keeps stopping"]);
    // The incident is saved before its report loads the rollback tools.
    // Let that check finish and schedule the next tick before advancing time.
    await vi.dynamicImportSettled();
    await turn();
    expect(lab.report).toHaveBeenCalledOnce();
    // One without a page has worked when it ran for a while.
    await docker("start", "w1", swarm("worker"));
    await pass(40);
    for (const c of ["w1", "w2", "w3"]) await crash("worker", c);
    await pass(5);
    expect(incidents()).toHaveLength(2);
  });

  it("isn't excused by the page of another part", async () => {
    const part = (name: string) => ({ "com.docker.compose.project": "media-x1", "com.docker.compose.service": name });
    lab.services = [app("media", { kind: "compose", composeType: "docker-compose", composeFile: "", domains: [{ domainId: "d", host: "media.localhost", https: false, port: 80, path: "/", certificateType: "none", serviceName: "web" }], deployments: [deployment("done", Date.now())] })];
    await start();
    await pass(10);
    for (let i = 0; i < 3; i++) await crash("media", `h${i}`, { labels: part("helper") });
    await pass(5);
    expect(incidents()).toEqual([]);
    for (let i = 0; i < 3; i++) await crash("media", `w${i}`, { labels: part("web") });
    await pass(5);
    expect(incidents()).toEqual(["crash: “media” keeps stopping"]);
  });

  it("doesn't get a second incident about its page", async () => {
    await start();
    lab.pages["shop.localhost"] = silent;
    for (const c of ["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8"]) { await crash("shop", c); await pass(20); }
    expect(listIncidents()).toHaveLength(1);
    expect(incidents()).toEqual(["crash: “shop” keeps stopping"]);
  });

  it("can be one part of several, and a helper that did its work is fine", async () => {
    lab.services = [app("cloud", { kind: "compose", composeType: "docker-compose", appName: "cloud-x1" })];
    await start();
    const part = (name: string) => ({ "com.docker.compose.project": "cloud-x1", "com.docker.compose.service": name });
    for (const c of ["m1", "m2", "m3", "m4"]) await crash("cloud", c, { code: "0", labels: part("migrate") });
    expect(listActivity()).toEqual([]);
    for (const c of ["w1", "w2", "w3"]) await crash("cloud", c, { labels: part("worker") });
    await pass(5);
    expect(incidents()).toEqual(["crash: “cloud” keeps stopping"]);
    expect(listIncidents()[0].detail).toMatch(/^Its part “worker” stopped by itself 3 times/);
  });

  it("is still known after a restart of Switchyard, and over when it runs", async () => {
    await start();
    for (const c of ["c1", "c2", "c3"]) await crash("shop", c);
    await pass(5);
    expect(incidents()).toHaveLength(1);
    await start();
    await pass(200);
    expect(incidents()).toHaveLength(1);
    await pass(200);
    expect(incidents()).toEqual([]);
  });
});

describe("an app without an address", () => {
  it("is fine again although its page isn't asked any more", async () => {
    await start();
    await pass(60);
    change("shop", { domains: [] });
    await pass(60);
    for (const container of ["c1", "c2", "c3"]) { await crash("shop", container); await pass(20); }
    expect(incidents()).toEqual(["crash: “shop” keeps stopping"]);
    await pass(600);
    expect(incidents()).toEqual([]);
    change("shop", { runtime: gone });
    await pass(120);
    expect(incidents()).toEqual(["crash: “shop” isn't running"]);
  });

  it("is fine again also with a new address that nobody has set up yet", async () => {
    await start();
    await pass(60);
    lab.pages["shop.example.com"] = unknown;
    change("shop", { domains: [{ domainId: "d2", host: "shop.example.com", https: false, port: 80, path: "/" }] });
    await pass(60);
    for (const container of ["c1", "c2", "c3"]) { await crash("shop", container); await pass(20); }
    expect(incidents()).toEqual(["crash: “shop” keeps stopping"]);
    await pass(600);
    expect(incidents()).toEqual([]);
  });

  it("has no page that is broken any more", async () => {
    await start();
    lab.pages["shop.localhost"] = broken;
    await pass(90);
    expect(incidents()).toHaveLength(1);
    change("shop", { domains: [] });
    await pass(60);
    expect(incidents()).toEqual([]);
    expect(listActivity()[0].title).toBe("“shop” has no address anymore");
  });

  it("that works is one whose address was switched off in Dokploy", async () => {
    lab.services = [app("shop", { domains: [{ domainId: "d1", host: "shop.localhost", https: false, port: 80, path: "/", off: true }] })];
    await start();
    await pass(300);
    expect(lab.asked).toEqual([]);
    expect(incidents()).toEqual([]);
    expect((await getYard()).health.shop).toMatchObject({ page: null, reach: "inside" });
  });
});

describe("an app that should run", () => {
  it("and doesn't, without ever starting, is an incident with the reason", async () => {
    await start();
    change("shop", { runtime: gone });
    lab.tasks["shop-x1"] = [{ CreatedAt: new Date().toISOString(), DesiredState: "shutdown", Status: { State: "rejected", Err: "No such image: shop:9", Timestamp: new Date().toISOString() } }];
    lab.pages["shop.localhost"] = silent;
    await pass(45);
    expect(listIncidents()).toEqual([]);
    await pass(90);
    expect(incidents()).toEqual(["crash: “shop” isn't running"]);
    expect(listIncidents()[0].detail).toBe("It should run, but it doesn't. Its image doesn't exist or isn't public.");
    change("shop", { runtime: running });
    delete lab.pages["shop.localhost"];
    await pass(400);
    expect(incidents()).toEqual([]);
  });

  it("but was stopped by hand past Dokploy stays off without a word, also after a restart of Switchyard", async () => {
    lab.services = [app("cloud", { kind: "compose", composeType: "docker-compose", domains: [] })];
    await start();
    const labels = { "com.docker.compose.project": "cloud-x1", "com.docker.compose.service": "web" };
    await docker("kill", "w1", { ...labels, signal: "15" });
    await docker("die", "w1", { ...labels, exitCode: "0" });
    change("cloud", { runtime: { health: "not-running", running: 0, total: 1 } });
    await pass(300);
    await start();
    await pass(300);
    expect(listIncidents()).toEqual([]);
  });

  it("and doesn't come back after the whole computer was switched off is an incident", async () => {
    lab.services = [app("cloud", { kind: "compose", composeType: "docker-compose", domains: [] })];
    await start();
    // Docker stops everything the same way as by hand, and Switchyard itself up to ten seconds later.
    const labels = { "com.docker.compose.project": "cloud-x1", "com.docker.compose.service": "web" };
    await docker("kill", "w1", { ...labels, signal: "15" });
    await docker("die", "w1", { ...labels, exitCode: "0" });
    await pass(10);
    change("cloud", { runtime: { health: "not-running", running: 0, total: 1 } });
    await start();
    await pass(150);
    expect(incidents()).toEqual(["crash: “cloud” isn't running"]);
  });

  it("and was stopped by hand once, but went on while Switchyard was off, is an incident as well", async () => {
    lab.services = [app("cloud", { kind: "compose", composeType: "docker-compose", domains: [] })];
    await start();
    const labels = { "com.docker.compose.project": "cloud-x1", "com.docker.compose.service": "web" };
    await docker("kill", "w1", { ...labels, signal: "15" });
    await docker("die", "w1", { ...labels, exitCode: "0" });
    await pass(20);
    await start();
    await pass(150);
    change("cloud", { runtime: { health: "not-running", running: 0, total: 1 } });
    await pass(150);
    expect(incidents()).toEqual(["crash: “cloud” isn't running"]);
  });

  describe("with several parts", () => {
    const labels = (part: string) => ({ "com.docker.compose.project": "cloud-x1", "com.docker.compose.service": part });
    const all = { health: "running", running: 2, total: 2 };
    const without = (...missing: string[]) => ({ health: "degraded", running: 1, total: 1 + missing.length, missing });
    /** As Docker describes a part that has ended. */
    const ended = (part: string, code: number, { lasted = 3600, policy = "no" } = {}) => {
      lab.containers = [{ Id: `${part}1`, Names: [`/cloud-x1-${part}-1`], State: "exited", Labels: labels(part) }];
      const at = (ago: number) => new Date(Date.now() - ago * 1000).toISOString();
      lab.inspected[`${part}1`] = { RestartCount: 0, HostConfig: { RestartPolicy: { Name: policy } }, State: { Status: "exited", Running: false, ExitCode: code, StartedAt: at(lasted), FinishedAt: at(0) } };
    };
    beforeEach(() => { lab.services = [app("cloud", { kind: "compose", composeType: "docker-compose", domains: [], runtime: all })]; });

    it("says so when one of them stops and stays away, until it is back for a while", async () => {
      await start();
      await docker("die", "worker1", { ...labels("worker"), exitCode: "1" });
      ended("worker", 1);
      lab.logs.worker1 = "Error: connect ECONNREFUSED 10.0.0.9:5432";
      change("cloud", { runtime: without("worker") });
      await pass(60);
      expect(incidents()).toEqual([]);
      await pass(60);
      expect(incidents()).toEqual(["crash: “cloud” runs only partly"]);
      expect(listIncidents()[0].detail).toBe("Its part “worker” isn't running. It stops with an error (code 1). Probably: something it needs doesn't answer, usually its database.");
      await pass(3600);
      expect(incidents()).toHaveLength(1);
      await docker("start", "worker1", labels("worker"));
      change("cloud", { runtime: all });
      await pass(240);
      expect(incidents()).toHaveLength(1);
      await pass(120);
      expect(incidents()).toEqual([]);
      expect(listIncidents()).toHaveLength(1);
    });

    it("gives the reason of one that ended while Switchyard was off", async () => {
      ended("worker", 1);
      lab.logs.worker1 = "Error: connect ECONNREFUSED 10.0.0.9:5432";
      await pass(7200);
      lab.quiet.worker1 = 7200_000;
      change("cloud", { runtime: without("worker") });
      await start();
      await pass(120);
      expect(listIncidents()[0].detail).toBe("Its part “worker” isn't running. It stops with an error (code 1). Probably: something it needs doesn't answer, usually its database.");
    });

    it("doesn't call it over when one that kept stopping has given up", async () => {
      await start();
      for (const c of ["w1", "w2", "w3"]) await crash("cloud", c, { labels: labels("worker") });
      await docker("die", "w4", { ...labels("worker"), exitCode: "1" });
      change("cloud", { runtime: without("worker") });
      await pass(3600);
      await start();
      await pass(3600);
      expect(incidents()).toEqual(["crash: “cloud” keeps stopping"]);
      expect(listIncidents()).toHaveLength(1);
      change("cloud", { runtime: all });
      await pass(360);
      expect(incidents()).toEqual([]);
    });

    it("names all that are missing, also when they never started", async () => {
      change("cloud", { composeType: "stack", runtime: { ...without("api", "worker", "cron"), desired: 4 } });
      const rejected = (Err: string) => [{ CreatedAt: new Date().toISOString(), DesiredState: "shutdown", Status: { State: "rejected", Err, Timestamp: new Date().toISOString() } }];
      lab.tasks["cloud-x1_api"] = rejected("No such image: api:9");
      await start();
      await pass(120);
      expect(incidents()).toEqual(["crash: “cloud” runs only partly"]);
      expect(listIncidents()[0].detail).toBe("Its parts “api”, “worker” and “cron” aren't running. “api”: Its image doesn't exist or isn't public.");
    });

    it("leaves one alone that somebody stopped by hand, also when it kept stopping before", async () => {
      await start();
      for (const c of ["w1", "w2", "w3"]) await crash("cloud", c, { labels: labels("worker") });
      await pass(5);
      expect(incidents()).toEqual(["crash: “cloud” keeps stopping"]);
      await docker("kill", "w4", { ...labels("worker"), signal: "15" });
      await docker("die", "w4", { ...labels("worker"), exitCode: "143" });
      change("cloud", { runtime: without("worker") });
      await pass(300);
      expect(incidents()).toEqual([]);
      expect((await getYard()).health.cloud).toMatchObject({ held: true, stopped: true });
      await pass(3600);
      await start();
      await pass(3600);
      expect(listIncidents()).toHaveLength(1);
      expect((await getYard()).health.cloud).toEqual({ serviceId: "cloud", reach: "inside", page: null, stopped: true });
    });

    it("tells nobody of a helper for one time that failed right away", async () => {
      ended("init", 1, { lasted: 3 });
      change("cloud", { runtime: without("init") });
      await start();
      await pass(3600);
      expect(incidents()).toEqual([]);
      // This one was meant to stay on.
      ended("init", 1, { lasted: 3, policy: "on-failure" });
      await pass(300);
      expect(incidents()).toEqual(["crash: “cloud” runs only partly"]);
    });
  });

  it("and doesn't is told also if Dokploy goes away in the meantime", async () => {
    lab.services = [app("shop", { domains: [] })];
    await start();
    change("shop", { runtime: gone });
    await pass(40);
    lab.dokploy = "away";
    await pass(120);
    expect(incidents()).toEqual(["crash: “shop” isn't running"]);
  });

  it("and is away again and again is one problem from its first return on", async () => {
    lab.services = [app("shop", { domains: [] })];
    await start();
    for (let round = 0; round < 8; round++) {
      change("shop", { runtime: gone });
      await pass(180);
      expect(mended()).toEqual([false]);
      change("shop", { runtime: running });
      await pass(40);
      // It runs, so nobody reads that it doesn't.
      expect(mended()).toEqual([true]);
      await pass(380);
    }
    expect(listIncidents()).toHaveLength(2);
    expect(incidents()).toHaveLength(1);
    await pass(1200);
    expect(incidents()).toHaveLength(1);
    await pass(300);
    expect(incidents()).toEqual([]);
  });

  it("but never did, or was stopped, isn't asked about again and again", async () => {
    lab.services = [app("shop", { status: "error", domains: [], runtime: gone, deployments: [deployment("error", Date.now() - 3600_000)] })];
    await start();
    await pass(300);
    const { loads } = lab;
    await pass(600);
    expect(incidents()).toEqual([]);
    expect(lab.loads - loads).toBeLessThan(25);
  });

  describe("while Docker doesn't answer", () => {
    it("is neither fine again nor broken", async () => {
      lab.services = ["shop", "blog", "news"].map((id) => app(id, { domains: [] }));
      await start();
      for (const c of ["c1", "c2", "c3"]) await crash("shop", c);
      change("blog", { runtime: gone });
      await pass(120);
      const both = ["crash: “blog” isn't running", "crash: “shop” keeps stopping"];
      expect(incidents()).toEqual(both);
      change("news", { runtime: gone });
      await pass(35);
      for (const id of ["shop", "blog", "news"]) change(id, { runtime: undefined });
      await pass(1800);
      expect(incidents()).toEqual(both);
      await start();
      await pass(1800);
      expect(incidents()).toEqual(both);
      expect(listIncidents()).toHaveLength(2);
      for (const id of ["shop", "blog"]) change(id, { runtime: running });
      change("news", { runtime: gone });
      await pass(400);
      expect(incidents()).toEqual(["crash: “news” isn't running"]);
    });

    it("still counts as broken when its page doesn't open, but nobody says that it runs", async () => {
      await start();
      change("shop", { runtime: undefined });
      lab.pages["shop.localhost"] = silent;
      await pass(120);
      expect(incidents()).toEqual(["page: “shop” doesn't open"]);
      const { text } = lab.report.mock.calls[0][0];
      expect(text).not.toContain("The app itself runs.");
      expect(text).toContain("Whether the app itself runs isn't known, because Docker doesn't answer.");
    });

    it("is unknown to an assistant, too", async () => {
      lab.services = [app("shop"), app("blog", { runtime: gone })];
      await start();
      for (const id of ["shop", "blog"]) change(id, { runtime: undefined });
      await pass(60);
      const { text } = await watchTools.find(({ name }) => name === "open_problems")!.run({}, { actor: { kind: "assistant", name: "Friday" } } as never);
      expect(text.split("\n")).toEqual([
        "- Whether the apps run is UNKNOWN right now, because Docker doesn't answer. The rest is what was known before.",
        "- blog: NOT RUNNING, although it should be.",
      ]);
    });
  });

  it("and says itself that it isn't well is an incident, too", async () => {
    lab.services = [app("cloud", { kind: "compose", composeType: "docker-compose", domains: [] })];
    await start();
    lab.sick = [{ Id: "db1", Labels: { "com.docker.compose.project": "cloud-x1", "com.docker.compose.service": "db" } }];
    await pass(45);
    expect(listIncidents()).toEqual([]);
    await pass(120);
    expect(incidents()).toEqual(["crash: “cloud” isn't well"]);
    lab.sick = [];
    await pass(400);
    expect(incidents()).toEqual([]);
  });

  it("and isn't well is told, and stays so, although Docker doesn't answer now and then", async () => {
    lab.services = [app("cloud", { kind: "compose", composeType: "docker-compose", domains: [] })];
    await start();
    lab.sick = [{ Id: "db1", Labels: { "com.docker.compose.project": "cloud-x1", "com.docker.compose.service": "db" } }];
    for (let minute = 0; minute < 3; minute++) {
      await pass(30);
      lab.slowDocker = !lab.slowDocker;
      await pass(30);
    }
    expect(incidents()).toEqual(["crash: “cloud” isn't well"]);
    lab.slowDocker = true;
    await pass(400);
    expect(incidents()).toEqual(["crash: “cloud” isn't well"]);
  });
});

describe("the disk", () => {
  const GB = 1e9;
  beforeEach(() => {
    lab.df = {
      LayersSize: 25 * GB,
      Images: [{ Size: 9 * GB, SharedSize: GB, Containers: 1 }, { Size: 13 * GB, SharedSize: GB, Containers: 0 }],
      BuildCache: [{ Size: 8 * GB, Shared: false, InUse: false }, { Size: 5 * GB, Shared: true, InUse: false }],
      Containers: [{ ...taskOf("shop-x1"), Mounts: [{ Type: "volume", Name: "films" }] }, { Names: ["/brain"], Labels: {}, Mounts: [{ Type: "volume", Name: "models" }] }],
      Volumes: [{ Name: "films", UsageData: { Size: 40 * GB } }, { Name: "models", UsageData: { Size: 3 * GB } }, { Name: "old", UsageData: { Size: 2 * GB } }, { Name: "unknown", UsageData: { Size: -1 } }],
    };
  });

  it("with less than a tenth free is an incident that names what takes the most, until there is room again", async () => {
    await start();
    lab.disk = { used: 91 * GB, total: 100 * GB };
    await pass(30);
    expect(incidents()).toEqual([]);
    await pass(60);
    expect(incidents()).toEqual(["disk: The disk is almost full"]);
    expect(listIncidents()[0].detail).toBe("9 GB of 100 GB are free. When nothing is left, apps stop working and can't save anything. "
      + "The most is taken by saved data of “shop” (40 GB), the programs of your apps (13 GB) and the rest of this computer (13 GB).");
    const { text } = lab.report.mock.calls[0][0];
    for (const line of ["Leftovers from building apps: 8 GB", "Saved data of “brain”: 3 GB", "Saved data that no app uses: 2 GB", "The rest of this computer, such as the system, your own files and the logs of the apps: 13 GB"]) expect(text).toContain(line);
    lab.disk = { used: 89 * GB, total: 100 * GB };
    await pass(120);
    expect(incidents()).toHaveLength(1);
    lab.disk = { used: 80 * GB, total: 100 * GB };
    await pass(30);
    expect(incidents()).toEqual([]);
    expect(listIncidents()).toHaveLength(1);
  });

  it("that goes on filling is told anew, but adding everything up is work for Docker", async () => {
    await start();
    lab.disk = { used: 92 * GB, total: 100 * GB };
    await pass(90);
    expect(listIncidents()[0].detail).toMatch(/^8 GB of 100 GB are free/);
    for (let used = 94; used < 99; used++) { lab.disk = { used: used * GB, total: 100 * GB }; await pass(30); }
    expect(lab.added).toBe(1);
    await pass(200);
    expect(listIncidents()[0].detail).toMatch(/^2 GB of 100 GB are free/);
    await pass(1200);
    expect(lab.added).toBe(2);
    expect(listIncidents()).toHaveLength(1);
  });

  it("with so much on it that adding it up takes minutes is told at once, and what takes the room follows", async () => {
    lab.adding = 200_000;
    lab.disk = { used: 95 * GB, total: 100 * GB };
    await start();
    await pass(170);
    expect(listIncidents()[0].detail).toBe("5 GB of 100 GB are free. When nothing is left, apps stop working and can't save anything.");
    await pass(320);
    expect(listIncidents()[0].detail).toContain("The most is taken by saved data of “shop” (40 GB)");
    expect(lab.added).toBe(1);
  });

  it("with less than 5 GB free is short, however small it is", async () => {
    lab.disk = { used: 34 * GB, total: 40 * GB };
    await start();
    await pass(120);
    expect(incidents()).toEqual([]);
    lab.disk = { used: 35.5 * GB, total: 40 * GB };
    await pass(120);
    expect(incidents()).toEqual(["disk: The disk is almost full"]);
  });

  it("isn't short with 700 GB free, however big it is, but with less than 50", async () => {
    lab.disk = { used: 7_300 * GB, total: 8_000 * GB };
    await start();
    await pass(120);
    expect(incidents()).toEqual([]);
    lab.disk = { used: 7_955 * GB, total: 8_000 * GB };
    await pass(120);
    expect(incidents()).toEqual(["disk: The disk is almost full"]);
    lab.disk = { used: 7_935 * GB, total: 8_000 * GB };
    await pass(60);
    expect(incidents()).toEqual([]);
  });

  it("that the owner knows about is told once more when hardly anything is left", async () => {
    lab.disk = { used: 92 * GB, total: 100 * GB };
    await start();
    await pass(120);
    ignoreIncident(listIncidents()[0].id);
    lab.disk = { used: 97 * GB, total: 100 * GB };
    await pass(600);
    expect(incidents()).toEqual([]);
    lab.disk = { used: 98.5 * GB, total: 100 * GB };
    await pass(60);
    expect(listIncidents({ open: true })).toMatchObject([{ kind: "disk", title: "There is hardly any room left on the disk", detail: expect.stringMatching(/^1\.5 GB of 100 GB are free\./) }]);
    ignoreIncident(listIncidents({ open: true })[0].id);
    lab.disk = { used: 99.9 * GB, total: 100 * GB };
    await pass(900);
    expect(incidents()).toEqual([]);
    lab.disk = { used: 80 * GB, total: 100 * GB };
    await pass(60);
    expect(listIncidents().every(({ closedAt }) => closedAt)).toBe(true);
  });

  it("isn't blamed on things that lie on another disk", async () => {
    // Docker counts 60 GB, but only 11 GB are taken here.
    lab.disk = { used: 11 * GB, total: 12 * GB };
    await start();
    await pass(120);
    expect(listIncidents()[0].detail).toBe("1 GB of 12 GB are free. When nothing is left, apps stop working and can't save anything.");
    const tool = watchTools.find(({ name }) => name === "machine_status")!;
    const { text } = await tool.run({ details: "disk" }, { actor: { kind: "assistant", name: "Friday" } } as never);
    expect(text).toMatch(/\nWhat uses it: UNKNOWN$/);
  });

  it("is short even if Docker can't say what takes the room", async () => {
    lab.df = {};
    lab.disk = { used: 99 * GB, total: 100 * GB };
    await start();
    await pass(120);
    expect(listIncidents()[0].detail).toBe("1 GB of 100 GB are free. When nothing is left, apps stop working and can't save anything.");
  });
});

describe("something in the assistant's computer that fills the disk", () => {
  const GB = 1e9;
  const free = (gb: number, total = 100) => { lab.disk = { used: (total - gb) * GB, total: total * GB }; };
  const work = (change: Partial<Work> = {}): Work => ({
    kind: "talk", id: "local-a", user: "10000", program: "dd", folder: "/opt/data/workspace/shop", written: 0, since: Date.now(), file: null, ...change,
  });
  const onThePhone = () => vi.mocked(notifyThrough).mock.calls.map(([, text]) => text);
  beforeEach(() => {
    changeSettings("assistant", { on: true, name: "Friday", watch: true });
    vi.mocked(listNotifications).mockResolvedValue([{ notificationId: "n1" }] as never);
    vi.mocked(notifyThrough).mockClear().mockResolvedValue({ sent: true, name: "Family chat" } as never);
  });
  afterEach(() => {
    vi.mocked(listNotifications).mockResolvedValue([]);
    vi.mocked(notifyThrough).mockResolvedValue({ sent: false, reason: "none", again: false });
  });

  it("is stopped before the disk is almost full, and both of them hear why", async () => {
    await start();
    lab.atWork = [work(), work({ id: "local-b", written: 0.2 * GB })];
    await pass(5);
    // As fast as a good disk, from a lot of room.
    for (let left = 80; left > 11 && !lab.stopped.length; left -= 2) {
      free(left);
      Object.assign(lab.atWork[0], { written: (80 - left) * GB, file: { path: "/opt/data/workspace/shop/out.log", bytes: (80 - left) * GB } });
      await pass(1);
    }
    expect(lab.stopped).toEqual([{
      id: "local-a", title: "Something in Friday's computer was about to fill the disk",
      detail: "“dd” had taken 68 GB, and only 12 GB were still free. Your apps need that to save their data, so Switchyard stopped it. Its biggest file is shop/out.log with 68 GB.",
    }]);
    expect(incidents()).toEqual([]);
    expect(listActivity().filter(({ action }) => action === "incident.disk").map(({ title, result }) => [title, result])).toEqual([
      ["Stopped something in Friday's computer before the disk was full", "done"], ["Something in Friday's computer was about to fill the disk", "failed"],
    ]);
    // It says itself that it is over.
    expect(onThePhone()).toEqual([`Switchyard: ${lab.stopped[0].title}. ${lab.stopped[0].detail}`]);
    // Nobody knows which conversation it came from, so it gets one of its own.
    expect(lab.report.mock.calls[0][0].text).toContain("It was started in /opt/data/workspace/shop.");
    // The other one did nothing wrong, and nothing more happens.
    await pass(120);
    expect(lab.stopped).toHaveLength(1);
  });

  it("costs nothing as long as there is room, or as long as nothing changes", async () => {
    await start();
    lab.atWork = [work({ written: 0.1 * GB })];
    for (let left = 80; left > 20; left -= 5) { free(left); await pass(60); }
    expect(lab.looks).toBe(0);
    free(12);
    await pass(3_600);
    expect(lab.looks).toBe(1);
  });

  it("may take a quarter of what is left where there was little from the beginning", async () => {
    free(8);
    await start();
    // The file that takes the room isn't open at that moment, and this one says nothing.
    lab.atWork = [work({ kind: "job", id: "job_1", since: Date.now(), file: { path: "/home/helper/.codex/state.sqlite", bytes: 0.5e6 } })];
    lab.told = "talk_1";
    for (const written of [0.5, 1, 1.5]) { free(8 - written); lab.atWork[0].written = written * GB; await pass(2); }
    expect(lab.stopped).toEqual([]);
    // First seen, then caught.
    for (const written of [1.7, 1.9]) { free(8 - written); lab.atWork[0].written = written * GB; await pass(2); }
    expect(lab.stopped).toEqual([{
      id: "job_1", title: "Claude Code was about to fill the disk",
      detail: "It had taken 1.9 GB, and only 6.1 GB were still free. Your apps need that to save their data, so Switchyard stopped it.",
    }]);
    expect(listActivity().find(({ action }) => action === "incident.disk")!.title).toBe("Stopped Claude Code before the disk was full");
    // It was told where the job came from.
    expect(lab.report).not.toHaveBeenCalled();
  });

  it("isn't whoever writes the same file again and again, and isn't blamed for what an app takes", async () => {
    free(14);
    await start();
    lab.atWork = [work({ written: 40 * GB })];
    free(13);
    await pass(300);
    expect(lab.stopped).toEqual([]);
    lab.atWork = [work({ written: 0.4 * GB }), work({ id: "local-b", written: 90 * GB, since: Date.now() + 300_000 })];
    free(6);
    await pass(300);
    expect(lab.looks).toBe(1);
    expect(lab.stopped).toEqual([]);
  });

  it("isn't one that wrote a lot some time ago, and has been quiet since", async () => {
    free(30);
    await start();
    lab.atWork = [work({ written: 9 * GB })];
    free(21);
    await pass(600);
    for (let left = 14; left > 4; left -= 1) { free(left); await pass(30); }
    expect(lab.looks).toBeGreaterThan(5);
    expect(lab.stopped).toEqual([]);
    // Until it goes on, also when others take the bigger part.
    free(3);
    Object.assign(lab.atWork[0], { written: 9.2 * GB, file: { path: "/opt/data/workspace/shop/gone.log (deleted)", bytes: 9.2 * GB } });
    await pass(2);
    expect(lab.stopped).toEqual([{ id: "local-a", title: expect.any(String), detail: expect.stringMatching(/had taken 9\.2 GB, .* so Switchyard stopped it\.$/) }]);
  });

  it("is tried again while it goes on, and stays an open incident", async () => {
    free(8);
    await start();
    lab.ended = false;
    lab.atWork = [work({ written: 2.5 * GB })];
    free(5.5);
    await pass(1);
    lab.atWork = [work({ written: 3 * GB })];
    free(5);
    await pass(1);
    expect(incidents()).toEqual(["disk: Something in Friday's computer was about to fill the disk"]);
    expect(lab.stopped[0].detail).toBe(listIncidents()[0].detail);
    expect(lab.stopped[0].detail).toBe("“dd” had taken 3 GB, and only 5 GB were still free. Your apps need that to save their data, but Switchyard couldn't stop it. Restart Friday's computer: beside the conversation, under Computer.");
    lab.atWork[0].written = 4 * GB;
    free(4);
    await pass(2);
    expect(lab.stopped.map(({ again }) => again)).toEqual([undefined, true]);
    expect(listIncidents().filter(({ title }) => title.startsWith("Something"))).toHaveLength(1);
    lab.ended = true;
    lab.atWork[0].written = 5 * GB;
    free(3);
    await pass(2);
    expect(incidents()).toEqual([]);
    expect(onThePhone()).toEqual([expect.stringMatching(/couldn't stop it/), "Switchyard: Over: Something in Friday's computer was about to fill the disk"]);
  });

  it("is nobody's business while the assistant is off", async () => {
    changeSettings("assistant", { on: false });
    await start();
    free(3);
    await pass(30);
    expect(lab.looks).toBe(0);
  });
});

describe("the memory of the computer", () => {
  it("that ran out is an incident, although no app was hit", async () => {
    lab.containers = [{ Id: "c1", ...taskOf("shop-x1") }, { Id: "b1", Names: ["/switchyard-models"], Labels: {} }];
    lab.use = { c1: 2 * 2 ** 30, b1: 11 * 2 ** 30 };
    await start();
    await pass(60);
    expect(incidents()).toEqual([]);
    lab.stops++;
    await pass(20);
    expect(incidents()).toEqual(["memory: This computer ran out of memory"]);
    expect(listIncidents()[0].detail).toBe("The system had to stop a program to keep going. The most memory is used by the brain on this computer (10 GB) and “shop” (1 GB). If this happens again, stop an app that you don't need.");
    await pass(1200);
    expect(incidents()).toHaveLength(1);
    await pass(700);
    expect(incidents()).toEqual([]);
  });

  it("is a new story once the computer was started again", async () => {
    await start();
    lab.stops++;
    await pass(20);
    newStart();
    await pass(30);
    expect(incidents()).toEqual(["memory: This computer ran out of memory"]);
    Object.assign(lab, { uptime: 5, stops: 0 });
    newStart();
    await pass(30);
    expect(incidents()).toEqual([]);
    expect(listActivity()[0]).toMatchObject({ title: "This computer was started again since it ran out of memory", result: "done" });
  });

  it("isn't blamed when something that is no app reaches a limit of its own, which is noted once", async () => {
    lab.limit.brain = 4 * 2 ** 30;
    await start();
    await pass(20);
    for (const [container, labels] of [["brain", { name: "switchyard-models" }], ["brain", { name: "switchyard-models" }], ["vanished", { name: "vanished", "com.docker.compose.project": "by-hand", "com.docker.compose.service": "web" }]] as const) {
      await docker("oom", container, labels);
      lab.stops++;
      await pass(30);
    }
    expect(listIncidents()).toEqual([]);
    expect(listActivity()).toMatchObject([
      { title: "“vanished” ran out of memory", detail: "It needed more than it may use, so the system stopped something in it. It isn't one of your apps.", target: null, result: "failed" },
      { title: "The brain on this computer ran out of memory", detail: "It needed more than the 4 GB it may use, so the system stopped something in it." },
    ]);
    // Without a limit it was the computer that had nothing left.
    lab.limit.printer = 0;
    await docker("oom", "printer", { name: "printer" });
    lab.stops++;
    await pass(30);
    expect(incidents()).toEqual(["memory: This computer ran out of memory"]);
  });

  it("is told about the app that was hit, if there is one", async () => {
    await start();
    lab.stops++;
    await crash("shop", "c1", { code: "137" });
    await pass(15);
    expect(incidents()).toEqual(["memory: “shop” ran out of memory"]);
    expect(listIncidents()[0].detail).toBe("This computer had no memory left, so the system stopped it.");
  });

  it("is fine when an app only reached its own limit", async () => {
    lab.limit.c1 = 64 * 1024 * 1024;
    await start();
    lab.stops++;
    await docker("oom", "c1", swarm("shop"));
    await crash("shop", "c1", { code: "137" });
    await pass(60);
    expect(incidents()).toEqual(["memory: “shop” ran out of memory"]);
  });
});

describe("Docker", () => {
  it("is listened to again when the line breaks, and nothing counts twice", async () => {
    await start();
    await docker("die", "c1", { ...swarm("shop"), exitCode: "1" });
    const last = { Type: "container", Action: "die", Actor: { ID: "c1", Attributes: { ...swarm("shop"), exitCode: "1" } }, time: Math.floor(Date.now() / 1000), timeNano: Date.now() * 1e6 + 1000 * nano };
    lab.docker!.destroy();
    await turn();
    await pass(10);
    expect(lab.since).toHaveLength(2);
    expect(lab.since[1]).toBeTruthy();
    // Docker repeats what happened since then, the last event included.
    lab.docker!.write(`${JSON.stringify(last)}\n${JSON.stringify(last)}\n`);
    await turn();
    await pass(30);
    expect(listIncidents()).toEqual([]);
    expect(listActivity()).toHaveLength(1);
  });

  it("is tried again and again while it can't be reached, but that is said only once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    lab.away = true;
    await start();
    await pass(300);
    expect(lab.since.length).toBeGreaterThan(8);
    expect(warn).toHaveBeenCalledTimes(1);
    lab.away = false;
    await pass(30);
    for (const id of ["c1", "c2", "c3"]) await crash("shop", id);
    await pass(10);
    expect(incidents()).toEqual(["crash: “shop” keeps stopping"]);
    warn.mockRestore();
  });
});

describe("what an assistant can ask", () => {
  const ask = async (name: string, input = {}) =>
    (await watchTools.find((tool) => tool.name === name)!.run(input, { actor: { kind: "assistant", name: "Friday" } } as never)).text;
  const container = (id: string, name: string, volume?: string) =>
    ({ Id: id, ...taskOf(name), Mounts: volume ? [{ Type: "volume", Name: volume }] : [] });

  it("is how this computer is, also what can't be known", async () => {
    await start();
    expect(await ask("machine_status")).toBe([
      "Processor: 20% busy (4 cores)", "Memory: 4 GB of 16 GB in use", "Disk: 20 GB of 100 GB in use, 80 GB free",
      "Graphics card: UNKNOWN (there is none, or it can't be asked)", "Temperature: UNKNOWN", "Switched on: 28 h ago",
    ].join("\n"));
  });

  it("is what uses the most memory or room, without a word about projects it may not see", async () => {
    lab.services = [app("shop"), app("diary", { projectId: "p2", projectName: "Private" })];
    lab.containers = [container("c1", "shop-x1", "v1"), container("c2", "diary-x1", "v2"), container("c3", "dokploy-postgres")];
    lab.use = { c1: 3 * 2 ** 30, c2: 6 * 2 ** 30, c3: 2 * 2 ** 30 };
    lab.df = { LayersSize: 5e9, Images: [], BuildCache: [], Containers: lab.containers, Volumes: [{ Name: "v1", UsageData: { Size: 1e9 } }, { Name: "v2", UsageData: { Size: 7e9 } }] };
    await start();
    expect(await ask("machine_status", { details: "memory" })).toMatch(/In use by:\n- “diary”: 5 GB\n- “shop”: 2 GB\n- Switchyard itself: 1 GB$/);
    changeSettings("assistant", { projects: ["p1"] });
    expect(await ask("machine_status", { details: "memory" })).toMatch(/In use by:\n- other programs: 6 GB\n- “shop”: 2 GB$/);
    const disk = await ask("machine_status", { details: "disk" });
    expect(disk).toMatch(/In use by:\n- other programs: 7 GB\n- the rest of this computer, .*: 7 GB\n- the programs of your apps: 5 GB\n- saved data of “shop”: 1 GB$/);
    expect(disk).not.toMatch(/diary|Private/);
  });

  it("is added up once for all who ask, and nobody waits longer than an assistant can", async () => {
    lab.services = [app("shop")];
    lab.df = { LayersSize: 5e9, Images: [], BuildCache: [], Containers: [], Volumes: [] };
    lab.adding = 100_000;
    await start();
    const [first, second] = [ask("machine_status", { details: "disk" }), ask("machine_status", { details: "disk" })];
    await pass(50);
    expect(await first).toMatch(/\nWhat uses it: UNKNOWN, because Docker hasn't answered yet\. Ask again in a minute\.$/);
    expect(await second).toBe(await first);
    await pass(60);
    expect(await ask("machine_status", { details: "disk" })).toContain("- the programs of your apps: 5 GB");
    expect(lab.added).toBe(1);
  });

  it("is what is wrong right now, as far as it may know", async () => {
    lab.services = [app("shop"), app("blog"), app("diary", { projectId: "p2", projectName: "Private" })];
    newStart();
    expect(await ask("open_problems")).toBe("UNKNOWN: Switchyard hasn't looked at the apps yet. Ask again in a minute.");
    await start();
    expect(await ask("open_problems")).toBe("Nothing is wrong that Switchyard knows of. It opened 3 pages, the last one just now.");
    lab.pages["blog.localhost"] = broken;
    lab.pages["diary.localhost"] = silent;
    lab.disk = { used: 97e9, total: 100e9 };
    await pass(200);
    const { loads } = lab;
    const all = await ask("open_problems");
    expect(all).toContain("- “diary” doesn't open (");
    expect(all).toContain("- The disk is almost full (began 2 min ago): 3 GB of 100 GB are free.");
    changeSettings("assistant", { projects: ["p1"] });
    const some = await ask("open_problems");
    expect(some).toContain("- “blog” doesn't show its page (began 2 min ago): http://blog.localhost answers with an error (500: a problem inside the app).");
    // That text can name apps, so it only gets the title.
    expect(some.split("\n")).toContain("- The disk is almost full (began 2 min ago)");
    expect(some).not.toContain("diary");
    // Called first when something doesn't work, so it must not wait for Dokploy.
    expect(lab.loads).toBe(loads);
  });

  it("is also what the owner ignores, and a page that never opened", async () => {
    await start();
    lab.pages["shop.localhost"] = silent;
    await pass(120);
    ignoreIncident(listIncidents()[0].id);
    lab.services.push(app("new"));
    lab.pages["new.localhost"] = broken;
    await pass(60);
    const text = await ask("open_problems");
    expect(text).toContain("- “shop” doesn't open (began 2 min ago, the owner knows and doesn't want to hear about it)");
    expect(text).toContain("- new: Its page answers with an error (500: a problem inside the app). It has never opened.");
  });

  it("is also an app that runs only partly, before anybody was told", async () => {
    lab.services = [app("cloud", { kind: "compose", composeType: "stack", runtime: { health: "degraded", running: 2, total: 3, desired: 3, missing: ["worker"] } })];
    await start();
    expect(await ask("open_problems")).toBe("- cloud: only partly running (2 of 3 parts, without worker).");
    lab.pages["cloud.localhost"] = broken;
    await pass(30);
    expect(await ask("open_problems")).toBe("- cloud: only partly running (2 of 3 parts, without worker).\n- cloud: Its page answers with an error (500: a problem inside the app).");
  });

  it("isn't hidden by a certificate that ends soon", async () => {
    lab.services = [app("shop", { domains: [{ domainId: "d", host: "shop.example.com", https: true, path: "/" }] })];
    lab.pages["shop.example.com"] = { ...opens, certificateEnds: Date.now() + 5 * 86_400_000 };
    await start();
    change("shop", { runtime: gone });
    await pass(40);
    const text = await ask("open_problems");
    expect(text).toContain("- The certificate of shop.example.com ends");
    expect(text).toContain("- shop: NOT RUNNING, although it should be.");
  });
});
