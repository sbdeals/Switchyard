import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const docker = vi.hoisted(() => ({ tasks: [] as object[], containers: [] as { Id: string; State: object; RestartCount: number }[], logs: "" }));
vi.mock("dockerode", () => ({
  default: class {
    async listTasks() { return docker.tasks; }
    async listContainers() { return docker.containers.map(({ Id }) => ({ Id, Names: [`/${Id}`], Labels: { "com.docker.compose.project": "stack-1" } })); }
    getContainer(id: string) {
      return { inspect: async () => docker.containers.find(({ Id }) => Id === id), logs: async () => Buffer.from(docker.logs) };
    }
  },
}));

import { readRunState, whyItStopped } from "./docker-tasks";

const task = (state: string, second: number, { code, err = "", container = `c${second}`, desired = "shutdown", version = "a", start = 0, part = "s" }: { code?: number; err?: string; container?: string; desired?: string; version?: string; start?: number; part?: string } = {}) => ({
  CreatedAt: new Date(second * 1000).toISOString(), DesiredState: desired, ServiceID: part, Spec: { ContainerSpec: { Env: [version] }, ForceUpdate: start },
  Status: { State: state, Err: err, Timestamp: new Date((second + 1) * 1000).toISOString(), ContainerStatus: { ContainerID: container, ExitCode: code } },
});

describe("why an app stopped", () => {
  it.each([
    [137, "", true, /more memory/], [137, "", false, /too much memory/], [1, "", false, /error \(code 1\)/], [0, "", false, /ends by itself/],
    [127, "", false, /doesn't exist in the image/], [null, "No such image: foo/bar:9", false, /doesn't exist or isn't public/],
    [null, 'failed to resolve reference "docker.io/foo/bar:9": docker.io/foo/bar:9: not found', false, /doesn't exist or isn't public/],
    [null, "driver failed: Bind for 0.0.0.0:80 failed: port is already allocated", false, /used by something else/],
    [null, "no suitable node (insufficient resources on 1 node)", false, /memory or processor/], [null, "task: unhealthy container", false, /health check/],
    [0, 'create shop-/data: "shop-/data" includes invalid characters for a local volume name', false, /^It can't be started: create shop-\/data: "shop-\/data" includes invalid characters/],
    [128, "failed to set up container networking", false, /^It can't be started: failed to set up container networking$/],
    // The code can be of the time before, when it was stopped.
    [137, "failed to set up container networking: could not find a network matching network mode x: network x not found", false, /^The network it was made with is gone/],
    [255, "failed to set up container networking: Could not attach to network 1a: rpc error: code = NotFound desc = network 1a not found", false, /^The network it was made with is gone/],
    [0, "Canceled: context canceled", false, /^It was called off before it began, .*very busy\. Try again$/], [null, "rpc error: code = Canceled desc = context canceled: context canceled", false, /called off/],
    // The end is missing, and whoever reads it can see that. Half a password isn't left.
    [128, `exec ${"shop ".repeat(80)}`, false, /^It can't be started: exec (?:shop )+…$/],
    [128, `exec ${"shop ".repeat(55)}--login=Plum-Cake-7741-tray`, false, /^It can't be started: exec (?:shop )+--login=…$/],
  ])("code %s, “%s”", (code, message, oom, words) => {
    expect(whyItStopped(code, message, oom)).toMatch(words);
  });
});

describe("the state of a Swarm app", () => {
  beforeEach(() => { docker.tasks = []; docker.containers = []; });
  const app = { kind: "application" as const, appName: "shop-1" };

  it("counts only what stopped after the deployment began", async () => {
    docker.tasks = [task("failed", 10, { code: 1 }), task("failed", 100, { code: 1 }), task("running", 110, { desired: "running" }), task("shutdown", 90, { code: 0 })];
    expect(await readRunState(app, 50_000)).toMatchObject({ running: 1, wanted: 1, stopped: 1, lastStop: 101_000 });
  });

  it("explains a failed new version with its own words, not with those of the old one that came back", async () => {
    docker.tasks = [task("failed", 130, { code: 2, container: "old" }), task("failed", 100, { code: 1, container: "new" }), task("failed", 120, { code: 2, container: "old" })];
    expect(await readRunState(app, 50_000, "first")).toMatchObject({ container: "new", reason: "It stops with an error (code 1)", stopped: 3, lastStop: 131_000 });
    expect(await readRunState(app, 50_000)).toMatchObject({ container: "old" });
  });

  it("knows whether Docker has put the version from before back", async () => {
    docker.tasks = [task("shutdown", 50), task("failed", 100, { code: 1, version: "b" }), task("running", 105, { desired: "running" })];
    expect(await readRunState(app, 90_000, "first")).toMatchObject({ running: 1, stopped: 1, wentBack: true, reason: "It stops with an error (code 1)" });
    // It got up at the second try.
    docker.tasks[2] = task("running", 105, { desired: "running", version: "b" });
    expect(await readRunState(app, 90_000, "first")).toMatchObject({ running: 1, stopped: 1, wentBack: false });
    docker.tasks.pop();
    expect(await readRunState(app, 90_000, "first")).toMatchObject({ running: 0, stopped: 1, wentBack: false });
  });

  it("knows it also when Docker has forgotten that the version from before ever ran", async () => {
    // It remembers five copies, and one start that fails can make that many. Only the first of them says why.
    const calledOff = { err: "Canceled: context canceled", code: 0 };
    docker.tasks = [
      task("failed", 100, { code: 1, version: "b", start: 7 }), task("rejected", 115, { ...calledOff, version: "b", start: 7 }),
      task("running", 116, { desired: "running", start: 6 }), task("rejected", 120, { ...calledOff, start: 6 }), task("shutdown", 125, { start: 6 }),
    ];
    expect(await readRunState(app, 90_000, "first")).toMatchObject({ running: 1, stopped: 2, wentBack: true, reason: "It stops with an error (code 1)" });
    // Then somebody mended it. Docker counts on from the version that it went back to.
    docker.tasks = [...docker.tasks.slice(1), task("running", 200, { desired: "running", version: "c", start: 7 })];
    docker.tasks[1] = task("shutdown", 116, { start: 6 });
    expect(await readRunState(app, 90_000, "first")).toMatchObject({ running: 1, stopped: 0, wentBack: false });
  });

  it("doesn't mind a copy that Docker called off because another one runs", async () => {
    docker.tasks = [task("shutdown", 50), task("rejected", 100, { err: "Canceled: context canceled", version: "b", start: 1 }), task("running", 105, { desired: "running", version: "b", start: 1 })];
    expect(await readRunState(app, 90_000, "first")).toMatchObject({ running: 1, stopped: 0, wentBack: false });
    docker.tasks[2] = task("running", 105, { desired: "running" });
    expect(await readRunState(app, 90_000, "first")).toMatchObject({ running: 1, stopped: 1, wentBack: true, reason: expect.stringContaining("called off") });
  });

  it("doesn't blame a new version for the stops of those before it", async () => {
    // It stopped again and again until somebody mended it.
    docker.tasks = [task("failed", 100, { code: 1 }), task("failed", 110, { code: 1 }), task("failed", 120, { code: 1 }), task("running", 130, { desired: "running", version: "b" })];
    expect(await readRunState(app, 90_000, "first")).toMatchObject({ running: 1, stopped: 0, reason: null, container: null, wentBack: false });
    // Docker took one back, and then a third one was fine.
    docker.tasks = [task("shutdown", 50), task("failed", 100, { code: 1, version: "b" }), task("shutdown", 105), task("running", 130, { desired: "running", version: "c" })];
    expect(await readRunState(app, 90_000)).toMatchObject({ running: 1, stopped: 0, wentBack: false });
  });

  it("doesn't take one part of a stack for the other", async () => {
    docker.tasks = [task("running", 100, { desired: "running", part: "web" }), task("failed", 100, { code: 1, part: "db", version: "b" }), task("failed", 110, { code: 1, part: "db", version: "b" }), task("running", 120, { desired: "running", part: "cache", version: "c" })];
    expect(await readRunState({ kind: "compose", appName: "shop-1", composeType: "stack" }, 90_000)).toMatchObject({ running: 2, stopped: 2, wentBack: false });
  });

  it("knows when the copy from before still answers", async () => {
    docker.tasks = [task("running", 100, { desired: "running" }), task("running", 50)];
    expect(await readRunState(app, 90_000)).toMatchObject({ running: 1, wanted: 1, leaving: 1 });
  });

  it("knows for how long the newest copy has been running", async () => {
    docker.tasks = [task("running", 100, { desired: "running" }), task("running", 50, { desired: "running" }), task("running", 200)];
    expect(await readRunState(app)).toMatchObject({ running: 2, upSince: 101_000 });
    docker.tasks = [task("failed", 100, { code: 1 })];
    expect(await readRunState(app)).toMatchObject({ running: 0, upSince: null });
  });

  it("notices an app that ends without an error although it should stay on", async () => {
    docker.tasks = [task("complete", 100, { code: 0 })];
    expect(await readRunState(app)).toMatchObject({ stopped: 1, reason: "It ends by itself instead of staying on" });
  });
});

describe("the state of a compose app", () => {
  const app = { kind: "compose" as const, appName: "stack-1", composeType: "docker-compose" };
  const container = (Id: string, State: object, RestartCount = 0) => ({ Id, RestartCount, State: { FinishedAt: "2026-01-01T00:00:00Z", Running: true, Restarting: false, ExitCode: 0, ...State } });

  it("doesn't mind a helper that did its work and ended", async () => {
    docker.containers = [container("web", {}), container("migrate", { Running: false })];
    expect(await readRunState(app)).toMatchObject({ running: 1, wanted: 1, stopped: 0, reason: null });
  });

  it("knows for how long the newest part has been running", async () => {
    const [early, late] = ["2026-01-01T00:00:10Z", "2026-01-01T00:00:20Z"];
    docker.containers = [container("web", { StartedAt: early }), container("db", { StartedAt: late }), container("migrate", { Running: false, StartedAt: "2026-01-01T00:00:30Z" })];
    expect(await readRunState(app)).toMatchObject({ upSince: Date.parse(late) });
  });

  it("sees the one that keeps restarting", async () => {
    docker.containers = [container("web", {}), container("worker", { Running: false, Restarting: true, ExitCode: 137, OOMKilled: true }, 6)];
    expect(await readRunState(app)).toMatchObject({ running: 1, wanted: 2, stopped: 6, container: "worker", reason: "It needed more memory than it may use, so it was stopped" });
  });
});
