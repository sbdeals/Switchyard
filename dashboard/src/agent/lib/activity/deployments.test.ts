import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordActivity, listActivity } from "../core/activity";
import { actAs } from "../core/actor";
import { all, closeDb } from "../core/db";
import { writeDownChange } from "../core/dokploy-log";
import { asOneAction } from "../core/grouping";
import { subscribe } from "../core/live";
import { rememberName } from "../core/names";
import type { Actor, LiveEvent } from "../core/types";
import { following } from "./calls";
import { look, loseSight } from "./deployments";

vi.mock("server-only", () => ({}));

/** Dokploy as far as this needs it: a list of deployments, a queue, and what was logged. */
const dokploy = vi.hoisted(() => ({
  list: [] as Record<string, unknown>[], queue: [] as { applicationId?: string; composeId?: string }[] | null,
  logs: {} as Record<string, string>, sources: {} as Record<string, string>, onTheirWay: new Set<{ path: string; body: unknown }>(),
}));
vi.mock("../dokploy", () => ({
  changesOnTheirWay: dokploy.onTheirWay,
  readDeploymentLogs: async (id: string) => dokploy.logs[id] ?? "",
  request: async (path: string) => {
    if (path === "deployment.allCentralized") return structuredClone(dokploy.list);
    if (path === "deployment.queueList") {
      if (!dokploy.queue) throw new Error("No such thing here");
      return dokploy.queue.map((data) => ({ data, state: "waiting" }));
    }
    const source = /^(?:application|compose)\.one\?\w+=(\w+)$/.exec(path)?.[1];
    return { sourceType: dokploy.sources[source ?? ""] };
  },
}));

const T0 = Date.UTC(2026, 11, 26, 8, 0, 0);
const SECOND = 1_000;
const sam: Actor = { kind: "owner", name: "sam@example.test" };

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_DB", ":memory:");
  vi.useFakeTimers({ now: T0 });
  Object.assign(dokploy, { list: [], queue: [], logs: {}, sources: {} });
  dokploy.onTheirWay.clear();
  following.active = true;
  rememberName("a1", "shop", "My business");
});
afterEach(() => { closeDb(); vi.unstubAllEnvs(); vi.useRealTimers(); following.active = false; });

const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * SECOND);
let made = 0;
/** A deployment turns up in Dokploy's list now. */
function begins(over: Record<string, unknown> = {}): Record<string, unknown> {
  const record = {
    deploymentId: `d${++made}`, title: "Manual deployment", description: "", status: "running", createdAt: new Date().toISOString(),
    finishedAt: null, errorMessage: null, applicationId: "a1", composeId: null, compose: null,
    application: { name: "shop", environment: { project: { name: "My business" } } }, ...over,
  };
  // Dokploy lists the newest first.
  dokploy.list.unshift(record);
  return record;
}
const ends = (record: Record<string, unknown>, status = "done", change: Record<string, unknown> = {}) =>
  Object.assign(record, { status, finishedAt: new Date().toISOString(), ...change });
/** The owner presses the button, and Dokploy says "yes, later". */
const press = (body: Record<string, unknown> = {}, verb = "deploy") =>
  writeDownChange({ path: `application.${verb}`, body: { applicationId: "a1", ...body }, email: sam.name, ms: 300 });
const lines = () => listActivity().map(({ actor, title, result }) => [actor.name, title, result]);

describe("a deployment the owner started here", () => {
  it("is one line that says how it really ended, and how long it took from the click", async () => {
    press();
    expect(lines()).toEqual([[sam.name, "Put shop online", "waiting"]]);
    expect(listActivity()[0].ms).toBeNull();
    later(2);
    const record = begins();
    expect(await look()).toBe(true);
    later(10);
    ends(record);
    expect(await look()).toBe(false);
    await look();
    expect(lines()).toEqual([[sam.name, "Put shop online", "done"]]);
    expect(listActivity()[0].ms).toBe(12_300);
  });

  it("is theirs also when they sent the code along", async () => {
    press({}, "dropDeployment");
    later(8);
    ends(begins());
    await look();
    expect(lines()).toEqual([[sam.name, "Put shop online", "done"]]);
  });

  it("is theirs also when the command line said first that it comes, and the code took two minutes to get there", async () => {
    press({}, "dropDeployment");
    later(125);
    expect(await look()).toBe(true);
    expect(lines()).toEqual([[sam.name, "Put shop online", "waiting"]]);
    ends(begins());
    await look();
    expect(lines()).toEqual([[sam.name, "Put shop online", "done"]]);
  });

  it("is the later one when somebody stopped the command line on the way and started it again", async () => {
    press({}, "dropDeployment");
    later(20);
    press({}, "dropDeployment");
    later(5);
    ends(begins());
    expect(await look()).toBe(true);
    expect(lines()).toEqual([[sam.name, "Put shop online", "done"], [sam.name, "Put shop online", "waiting"]]);
    later(180);
    expect(await look()).toBe(false);
    expect(listActivity()[1]).toMatchObject({ result: "failed", error: expect.stringContaining("no record") });
  });

  it("says why it failed, without a line of the log, which can hold a password", async () => {
    press();
    const record = begins();
    dokploy.logs[record.deploymentId as string] = "PASSWORD=hunter2\nnpm ERR! code ERESOLVE\nnpm ERR! ERESOLVE unable to resolve dependency tree";
    ends(record, "error", { errorMessage: "PASSWORD=hunter2" });
    await look();
    const [entry] = listActivity();
    // The sentence is for the owner. Whoever wrote the app finds the technical words when the entry is opened.
    expect(entry).toMatchObject({ result: "failed", error: "Two packages that it uses don't fit together." });
    expect(entry.detail).toMatch(/^Package dependencies conflict\. /);
    expect(JSON.stringify(entry)).not.toContain("hunter2");
  });

  it("says when it was the app itself that gave up", async () => {
    press();
    const record = begins();
    dokploy.logs[record.deploymentId as string] = "Pulling image completed.\nSwarm service rollback paused: task: non-zero exit (1), exit code 1";
    ends(record, "error");
    await look();
    expect(listActivity()[0].error).toBe("It was started, but stopped by itself right away. Open the app to read what it said.");
  });

  it("says so when nobody knows why it failed, or when somebody stopped it", async () => {
    press();
    ends(begins(), "error");
    await look();
    expect(listActivity()[0]).toMatchObject({ result: "failed", error: expect.stringContaining("Open the app") });
    later(5);
    press();
    ends(begins(), "cancelled", { finishedAt: null });
    await look();
    expect(listActivity()[0]).toMatchObject({ result: "failed", error: "It was stopped before it was done.", ms: null });
  });

  it("is recognised after Dokploy has replaced its title by the last commit", async () => {
    press();
    later(1);
    ends(begins(), "done", { title: "Fix the opening hours", description: "Commit: 1a2b3c4d" });
    await look();
    expect(lines()).toEqual([[sam.name, "Put shop online", "done"]]);
  });

  it("waits for its turn as long as it stands in the queue", async () => {
    press();
    dokploy.queue = [{ applicationId: "a1" }];
    later(600);
    expect(await look()).toBe(true);
    expect(lines()).toEqual([[sam.name, "Put shop online", "waiting"]]);
    dokploy.queue = [];
    ends(begins());
    await look();
    expect(lines()).toEqual([[sam.name, "Put shop online", "done"]]);
  });

  it("doesn't wait forever for one that never came, and the next one gets its own end", async () => {
    press();
    later(30);
    expect(await look()).toBe(true);
    later(60);
    expect(await look()).toBe(false);
    expect(listActivity()[0]).toMatchObject({ result: "failed", error: expect.stringContaining("no record") });
    press();
    const second = begins();
    expect(await look()).toBe(true);
    ends(second);
    await look();
    expect(lines().map(([, , result]) => result)).toEqual(["done", "failed"]);
  });

  it("keeps waiting while the queue can't be read", async () => {
    press();
    dokploy.queue = null;
    later(300);
    expect(await look()).toBe(true);
    expect(lines()).toEqual([[sam.name, "Put shop online", "waiting"]]);
    later(3_600);
    expect(await look()).toBe(false);
    expect(lines()[0][2]).toBe("failed");
  });

  it("ends as well when the app is deleted in the middle", async () => {
    press();
    begins();
    await look();
    dokploy.list = [];
    expect(await look()).toBe(false);
    expect(listActivity()[0]).toMatchObject({ result: "failed", error: expect.stringContaining("no record") });
  });

  it("gives every one its own end, in the order of the clicks", async () => {
    press();
    later(1);
    press({}, "redeploy");
    later(1);
    press();
    ends(begins());
    later(1);
    ends(begins({ title: "Rebuild deployment" }), "error");
    later(1);
    begins();
    await look();
    expect(lines()).toEqual([
      [sam.name, "Put shop online", "waiting"], [sam.name, "Put shop online again", "failed"], [sam.name, "Put shop online", "done"],
    ]);
  });

  it("is still followed when the answer took too long: it may have been accepted", async () => {
    later(30);
    writeDownChange({
      path: "application.deploy", body: { applicationId: "a1" }, email: sam.name, ms: 30_000,
      error: new Error("Dokploy has not answered yet.", { cause: Object.assign(new Error("timeout"), { name: "TimeoutError" }) }),
    });
    expect(lines()).toEqual([[sam.name, "Put shop online", "waiting"]]);
    ends(begins({ createdAt: new Date(T0 + SECOND).toISOString() }));
    await look();
    expect(lines()).toEqual([[sam.name, "Put shop online", "done"]]);
  });

  it("is over at once when Dokploy says no", async () => {
    writeDownChange({ path: "application.deploy", body: { applicationId: "a1" }, email: sam.name, ms: 5, error: new Error("no") });
    expect(lines()).toEqual([[sam.name, "Put shop online", "failed"]]);
    expect(await look()).toBe(false);
  });

  it("tells the open pages at the start and at the end", async () => {
    const events: LiveEvent[] = [];
    const stop = subscribe((event) => events.push(event));
    press();
    ends(begins());
    await look();
    stop();
    expect(events.map((event) => event.type === "activity" && [event.entry.id, event.entry.result])).toEqual([
      [listActivity()[0].id, "waiting"], [listActivity()[0].id, "done"],
    ]);
  });
});

describe("when nobody can look how it ended", () => {
  it("never claims that it is done, and says how it is as soon as somebody can see it", async () => {
    following.active = false;
    press();
    expect(listActivity()[0]).toMatchObject({ result: "unknown", error: expect.stringContaining("couldn't see how it ended"), ms: null });
    const record = begins();
    following.active = true;
    await look();
    expect(listActivity()[0]).toMatchObject({ result: "waiting", error: null });
    later(8);
    ends(record, "error");
    await look();
    expect(listActivity()[0]).toMatchObject({ result: "failed", error: expect.stringContaining("Something went wrong"), ms: 8_300 });
  });

  it("doesn't go on saying that it is under way", async () => {
    press();
    const record = begins();
    await look();
    recordActivity({ actor: sam, action: "assistant.x", title: "Something else", result: "waiting" });
    loseSight();
    expect(lines()).toEqual([[sam.name, "Something else", "waiting"], [sam.name, "Put shop online", "unknown"]]);
    ends(record);
    await look();
    expect(listActivity()[1]).toMatchObject({ result: "done", error: null });
  });

  it("leaves it at that if Dokploy has forgotten it by then", async () => {
    following.active = false;
    press();
    later(86_400);
    await look();
    expect(listActivity()[0]).toMatchObject({ result: "unknown", error: expect.stringContaining("couldn't see how it ended") });
  });
});

describe("a deployment that somebody else started", () => {
  it("is told once: first that it runs, then how it ended", async () => {
    const record = begins();
    await look();
    expect(lines()).toEqual([["Dokploy", "Put shop online", "waiting"]]);
    await look();
    later(20);
    ends(record);
    await look();
    await look();
    expect(lines()).toEqual([["Dokploy", "Put shop online", "done"]]);
    expect(listActivity()[0]).toMatchObject({ at: T0, ms: 20_000, target: { kind: "application", id: "a1", name: "shop", project: "My business" } });
  });

  it("names who pushed new code, and what was in it", async () => {
    dokploy.sources.a1 = "github";
    const record = begins({ title: "Fix the opening hours\n\nThey were wrong.", description: "Hash: 1a2b3c4d" });
    await look();
    ends(record, "done", { title: "Fix the opening hours", description: "Commit: 1a2b3c4d" });
    await look();
    expect(lines()).toEqual([["GitHub", "Put shop online: “Fix the opening hours”", "done"]]);
  });

  it("still says where it came from when it ends badly", async () => {
    dokploy.sources.a1 = "github";
    const record = begins({ title: "Fix the prices", description: "Hash: 1a2b3c4d" });
    await look();
    dokploy.logs[record.deploymentId as string] = "npm ERR! ERESOLVE unable to resolve dependency tree";
    ends(record, "error");
    await look();
    expect(listActivity()[0]).toMatchObject({ result: "failed", detail: expect.stringMatching(/^Somebody pushed new code\.\n\S/) });
  });

  it("is told at once when it was a push, also while one of ours still waits", async () => {
    press();
    later(1);
    begins({ title: "Fix the prices", description: "Hash: 1a2b3c4d" });
    await look();
    expect(lines().sort()).toEqual([["Update link", "Put shop online: “Fix the prices”", "waiting"], [sam.name, "Put shop online", "waiting"]]);
  });

  it("keeps a long story short", async () => {
    ends(begins({ title: "word ".repeat(60) }));
    await look();
    expect(lines()[0][1]).toBe(`Put shop online: “${"word ".repeat(18).slice(0, 89)}…”`);
  });

  it("is Switchyard's own when everything is put back, which happens while nobody here can look", async () => {
    const [, words] = /title\\":\\"([^$]+)/.exec(readFileSync("backup/backup.sh", "utf8"))!;
    ends(begins({ title: `${words}2026-12-25` }));
    later(1);
    ends(begins({ title: `${words}2026-12-25`, description: "Commit: 1a2b3c4d" }));
    await look();
    const title = "Put shop online: “Put back from the copy of 2026-12-25”";
    expect(lines()).toEqual([["Dokploy", title, "done"], ["Switchyard", title, "done"]]);
    expect(listActivity()[1].detail).toBe("");
  });

  it("is Switchyard's own when `switchyard up` finds an app gone and has it made again", async () => {
    const [, words] = /MADE_AGAIN = "([^"]+)"/.exec(readFileSync("../cli/src/core/repair.ts", "utf8"))!;
    ends(begins({ title: words }));
    await look();
    expect(lines()).toEqual([["Switchyard", `Put shop online: “${words}”`, "done"]]);
    expect(listActivity()[0].detail).toBe("");
  });

  it("does not guess when it can't know", async () => {
    dokploy.sources.a1 = "github";
    ends(begins({ title: "Fix the opening hours", description: "Commit: 1a2b3c4d" }));
    await look();
    expect(lines()).toEqual([["Dokploy", "Put shop online: “Fix the opening hours”", "done"]]);
  });

  it("is not mixed up with one of ours for the same app at the same time", async () => {
    const theirs = begins();
    later(0.5);
    actAs({ kind: "assistant", name: "Friday" }, () => press({ title: "Started by Friday" }));
    expect(await look()).toBe(true);
    ends(theirs, "error");
    const ours = begins({ title: "Started by Friday" });
    await look();
    later(3);
    ends(ours);
    await look();
    expect(lines().sort()).toEqual([["Dokploy", "Put shop online", "failed"], ["Friday", "Put shop online", "done"]]);
  });

  it("is not taken for ours when it began before the click, or is another app's", async () => {
    const before = begins();
    later(5);
    press();
    ends(before, "error");
    ends(begins({ applicationId: "a2", application: { name: "blog" } }));
    await look();
    expect(lines().sort()).toEqual([
      ["Dokploy", "Put blog online", "done"], ["Dokploy", "Put shop online", "failed"], [sam.name, "Put shop online", "waiting"],
    ]);
    ends(begins());
    await look();
    expect(lines().filter(([who]) => who === sam.name)).toEqual([[sam.name, "Put shop online", "done"]]);
    expect(lines()).toHaveLength(3);
  });

  it("waits with its verdict while one of ours is on its way", async () => {
    const call = { path: "application.deploy", body: { applicationId: "a1" } };
    dokploy.onTheirWay.add(call);
    later(1);
    const record = ends(begins());
    await look();
    expect(lines()).toEqual([]);
    later(1);
    dokploy.onTheirWay.delete(call);
    writeDownChange({ ...call, email: sam.name, ms: 2_000 });
    await look();
    expect(lines()).toEqual([[sam.name, "Put shop online", "done"]]);
    expect(record.status).toBe("done");
  });

  it("is ours after all if ours never shows up under a name we know", async () => {
    press();
    later(1);
    const record = begins({ title: "Deployment by hand" });
    expect(await look()).toBe(true);
    ends(record);
    later(90);
    await look();
    expect(lines()).toEqual([[sam.name, "Put shop online", "done"]]);
  });

  it("keeps quiet about planned tasks and backups, which are in the same list", async () => {
    begins({ applicationId: null, application: null, scheduleId: "s1", title: "Nightly" });
    expect(await look()).toBe(false);
    expect(lines()).toEqual([]);
  });

  it("puts what happened before the first look in its place, without telling it as news", async () => {
    const events: LiveEvent[] = [];
    const stop = subscribe((event) => events.push(event));
    for (const day of [3, 2, 1]) begins({ status: "done", createdAt: new Date(T0 - day * 86_400_000).toISOString(), finishedAt: new Date(T0 - day * 86_400_000 + 5_000).toISOString(), title: `Day ${day}` });
    recordActivity({ actor: sam, action: "x", title: "Now", result: "done" });
    await look();
    stop();
    expect(listActivity().map(({ title, ms }) => [title, ms])).toEqual([
      ["Now", null], ["Put shop online: “Day 1”", 5_000], ["Put shop online: “Day 2”", 5_000], ["Put shop online: “Day 3”", 5_000],
    ]);
    expect(events).toHaveLength(1);
  });

  it("doesn't let the owner wait until a long history is written down", async () => {
    for (let day = 300; day > 0; day--) ends(begins({ createdAt: new Date(T0 - day * 86_400_000).toISOString(), title: `Day ${day}` }));
    press();
    ends(begins());
    expect(await look()).toBe(true);
    expect(lines().slice(0, 2)).toEqual([[sam.name, "Put shop online", "done"], ["Dokploy", "Put shop online: “Day 1”", "done"]]);
    expect(all("SELECT id FROM activity").length).toBeLessThan(100);
    while (await look());
    expect(all("SELECT id FROM activity")).toHaveLength(301);
  });

  it("knows a stack as well as an app", async () => {
    begins({ applicationId: null, application: null, composeId: "c1", compose: { name: "films", environment: { project: { name: "Home" } } }, title: "Rebuild deployment" });
    await look();
    expect(listActivity()[0]).toMatchObject({ title: "Put films online again", target: { kind: "compose", id: "c1", name: "films", project: "Home" } });
  });
});

describe("a deployment as part of something bigger", () => {
  it("is not told a second time: the assistant's own line says how it ended", async () => {
    const friday: Actor = { kind: "assistant", name: "Friday" };
    await actAs(friday, () => asOneAction({ actor: friday, action: "assistant.deploy_again", title: "Put shop online" }, async () => {
      press({ title: "Started by Friday" });
      ends(begins({ title: "Started by Friday" }));
      await look();
    }));
    await look();
    expect(lines()).toEqual([["Friday", "Put shop online", "done"]]);
  });
});

describe("over the years", () => {
  it("survives a restart in the middle", async () => {
    press();
    const record = begins();
    await look();
    // What was in memory is gone; the notebook is not.
    following.active = false;
    following.active = true;
    ends(record);
    await look();
    expect(lines()).toEqual([[sam.name, "Put shop online", "done"]]);
  });

  it("forgets what Dokploy has forgotten, but not because its list came back empty once", async () => {
    press();
    ends(begins());
    await look();
    const before = dokploy.list;
    dokploy.list = [];
    await look();
    dokploy.list = before;
    await look();
    expect(lines()).toHaveLength(1);
    dokploy.list = [];
    ends(begins());
    await look();
    expect(all("SELECT * FROM deployments")).toHaveLength(1);
  });
});
