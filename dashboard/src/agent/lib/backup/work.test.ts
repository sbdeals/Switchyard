import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../assistant/engine", () => ({ report: vi.fn(async () => null) }));
vi.mock("./place", () => ({ placeOf: async () => ({ source: "/x", shown: "/var/lib/switchyard/backups", chosen: false, hidden: false }) }));
vi.mock("../dokploy", () => ({ withSystemSession: (work: () => unknown) => work() }));
const fake = vi.hoisted(() => ({
  calls: [] as { words: string[]; env?: Record<string, string> }[],
  /** What the program says, by its first word. A function is asked with the words. */
  says: {} as Record<string, string[] | ((signal?: AbortSignal) => Promise<string[]>)>,
  code: 0, before: null as Before | null, wake: vi.fn<(keeper?: string) => Promise<string>>(async () => "nothing"),
  services: [] as { id: string; appName: string; name: string; kind: string; projectName: string; env: string }[],
  deploy: vi.fn(), look: vi.fn(),
  /** What Dokploy starts a new version of. */
  updating: [] as { appName: string; name: string }[], dokployAnswers: true, readable: true,
  /** Folders for which an app has no storage. Null: it doesn't run. */
  nameless: {} as Record<string, string[] | null>, keep: vi.fn(),
  /** What it saved outside of any storage. */
  loses: {} as Record<string, object>,
}));
vi.mock("../loss", async (original) => ({ ...await original<object>(), whatGetsLost: async ({ appName }: { appName: string }) => fake.loses[appName] ?? { state: "nothing", places: [], more: 0 } }));
vi.mock("../storage", () => ({ namelessFolders: async ({ appName }: { appName: string }) => (appName in fake.nameless ? fake.nameless[appName] : []), keepFolders: fake.keep }));
vi.mock("./helper", async () => {
  const { listen } = await import("./told");
  const hear = async (lines: string[], told?: (heard: unknown) => void) => { const ear = listen(); for (const line of lines) { ear.line(line.replaceAll(" | ", "\t")); told?.(ear.heard); } return { heard: ear.heard, code: fake.code }; };
  const say = async (words: string[], signal?: AbortSignal) => { const lines = fake.says[words[0]] ?? []; return typeof lines === "function" ? lines(signal) : lines; };
  return {
    runHelper: async (words: string[], { env, told, signal }: { env?: Record<string, string>; told?: (heard: unknown) => void; signal?: AbortSignal } = {}) => { fake.calls.push({ words, env }); return hear(await say(env?.REASON === "before" ? ["before"] : words, signal), told); },
    followHelper: async ({ told }: { told?: (heard: unknown) => void } = {}) => hear(await say(["follow"]), told),
    helperFromBefore: async () => fake.before,
  };
});
vi.mock("./wake", () => ({ STORAGE_KEEPER: "storage", wakeFrozen: fake.wake }));
vi.mock("../walls/projects", () => ({ readProjects: async () => { if (!fake.dokployAnswers) throw new Error("ECONNREFUSED"); return [{ apps: fake.services }]; }, updating: async (apps: { appName: string }[]) => fake.updating.filter(({ appName }) => apps.some((app) => app.appName === appName)) }));
vi.mock("./present", () => ({ settingsReadable: async () => fake.readable }));
vi.mock("../gateway/workspace", () => ({ systemWorkspace: async () => { if (!fake.services) throw new Error("ECONNREFUSED"); return { services: fake.services, projects: [] }; }, forgetWorkspace: () => {}, targetOf: ({ kind, id, name }: { kind: string; id: string; name: string }) => ({ kind, id, name }) }));
vi.mock("../gateway/deploy", () => ({ deployAndCheck: fake.deploy, seeWhetherItWorks: fake.look }));
import { listActivity } from "../core/activity";
import { run } from "../core/db";
import { jobEnd, listJobs, stopJob } from "../core/jobs";
import { Refusal } from "../core/route";
import { changeSettings, DEFAULT_SETTINGS } from "../core/settings";
import { listIncidents } from "../watch/incidents";
import { attempts, listCopies, writeDown } from "./copies";
import type { Before } from "./helper";
import { beingPutBack } from "./hold";
import { goOn, isBusy, lookAgain, makeCopy, pickUp, putBack, testCopy, tryFolder, unfinishedNow } from "./work";

const NIGHT = "2026-12-26T02-00-00Z";
const seconds = Date.parse("2026-12-26T02:00:00Z") / 1000;
const LISTED = [
  `copy | ${NIGHT} | night | ${seconds} | ${seconds + 60} | 812000000 | `, "part | volume | shop | shop-data | 300 | 420", "part | database | shop-db | shop-db | 512 | postgres", "part | dokploy | dokploy-postgres | dokploy-postgres | 9 | postgres",
  "app | shop | application | id-shop | Shop | Home", "app | shop-db | postgres | id-db | Shop database | Home", `test | ok | ${seconds + 90} | 1 | 83 | 0 |  | `, "folder | 9000 | 20000 | other",
];
const GOOD = [`started | ${NIGHT} | night`, "room | 1000 | 9000 | 500", "at | 500", "doing | volume | shop | shop-data", `made | ${NIGHT} | 812000000 | 0`, "testing | files |  | ", "tested | ok | 1 | 83 | 0 |  | ", ...LISTED];
const titles = () => listActivity({ limit: 20 }).map(({ title, result, error }) => [title, result, error]);
const shop = { id: "id-shop", appName: "shop", name: "Shop", kind: "application", projectName: "Home", env: "postgresql://shop-db" };

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-12-26T12:00:00Z"), toFake: ["Date"] });
  Object.assign((globalThis as unknown as { __switchyardCopies: object }).__switchyardCopies, { folder: null, unfinished: null });
  for (const table of ["backups", "incidents", "activity"]) run(`DELETE FROM ${table}`);
  changeSettings("backup", { ...DEFAULT_SETTINGS.backup, timezone: "UTC" });
  Object.assign(fake, { calls: [], says: { make: GOOD, list: LISTED }, code: 0, before: null, updating: [], dokployAnswers: true, readable: true, nameless: {}, loses: {}, services: [shop, { ...shop, id: "id-db", appName: "shop-db", name: "Shop database", kind: "database", env: "" }] });
  fake.wake.mockReset().mockResolvedValue("nothing");
  fake.keep.mockReset().mockImplementation(async ({ appName }: { appName: string }) => { fake.calls.push({ words: ["storage", appName] }); fake.nameless[appName] = []; });
  fake.look.mockReset().mockResolvedValue({ ok: true, short: "it opens at shop.localhost" });
  fake.deploy.mockReset().mockResolvedValue({ ok: true, summary: "Put Shop online again: it opens at shop.localhost" });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("making a copy", () => {
  it("is a job that ends with how big it is and how it was tested", async () => {
    const end = await jobEnd(makeCopy("night").id);
    expect(end).toMatchObject({ state: "done", note: "812 MB, tested: 1 database with 83 tables put back and opened" });
    expect(fake.calls).toEqual([{ words: ["make"], env: { REASON: "night" } }]);
    expect(listCopies()).toHaveLength(1);
    expect(titles()).toEqual([["Made a copy of everything", "done", null]]);
    expect(listIncidents({ open: true })).toEqual([]);
  });

  it("says what isn't in it, because it is outside of any storage", async () => {
    fake.loses = { shop: { state: "something", places: ["/srv/shop/orders.txt"], more: 2 }, "shop-db": { state: "unknown", places: [], more: 0 } };
    const outside = "What apps had saved outside of their storage isn't in it: Shop (/srv/shop/orders.txt and 2 more), Shop database (Switchyard couldn't look into it)";
    expect((await jobEnd(makeCopy("owner").id))?.note).toBe(`812 MB, tested: 1 database with 83 tables put back and opened. ${outside}`);
    expect(listIncidents({ open: true })).toEqual([]);
    fake.says.make = [...GOOD.slice(0, 7), LISTED[0], "part | missing | shop | shop-data | 0 | It was started again and again.", ...LISTED.slice(3)];
    expect((await jobEnd(makeCopy("owner").id))?.error).toBe(`A copy was made, but “Shop” couldn't be copied. ${outside}.`);
  });

  it("that fails is something wrong, until one works", async () => {
    fake.says.make = [`started | ${NIGHT} | night`, "room | 12000000000 | 8000000000 | 5000000000", "failed | room | 12000000000 | 8000000000 | 5000000000"]; fake.code = 1;
    const end = await jobEnd(makeCopy("night").id);
    expect(end?.error).toBe("There isn't enough room for a copy: it needs up to 12 GB, 8 GB are free, and 5 GB of them have to stay free. Keep fewer copies, make room, or choose a folder on another disk.");
    expect(listIncidents({ open: true })).toMatchObject([{ kind: "backup", title: "The last copy didn't work", detail: `${end?.error} There is no complete copy that was tested.` }]);
    expect(attempts()).toMatchObject([{ good: false, night: true }]);
    run("UPDATE backups SET started_at = started_at - 5000");
    fake.says.make = GOOD.map((line) => line.replaceAll(String(seconds), String(Math.floor(Date.now() / 1000)))); fake.code = 0;
    await jobEnd(makeCopy("owner").id);
    expect(listIncidents({ open: true })).toEqual([]);
    expect(titles().map(([title]) => title)).toContain("The copies work again");
  });

  it("that isn't complete, or can't be opened, is something wrong as well", async () => {
    fake.says.make = [...GOOD.slice(0, 7), LISTED[0], "part | missing | shop | shop-data | 0 | It was started again and again.", ...LISTED.slice(3)];
    expect((await jobEnd(makeCopy("night").id))?.error).toBe("A copy was made, but “Shop” couldn't be copied.");
    expect(listIncidents({ open: true })).toMatchObject([{ title: "The last copy isn't complete", detail: "“Shop” couldn't be copied. Everything else is in it. There is no complete copy that was tested." }]);
    fake.says.make = [...GOOD.slice(0, 7), ...LISTED.map((line) => line.replace(/^test .*/, `test | failed | ${seconds} | 0 | 0 | 0 | shop-db | invalid page header`))];
    expect((await jobEnd(makeCopy("night").id))?.error).toBe("A copy was made, but the test failed: “Shop database” couldn't be opened.");
    expect(listIncidents({ open: true })).toMatchObject([{ title: "The last copy can't be put back", detail: "Switchyard tried it out, and the test failed: “Shop database” couldn't be opened. There is no complete copy that was tested." }]);
  });

  it("names what isn't in it and what that means, and the last one that has everything", async () => {
    const old = seconds - 86_400;
    const before = [`copy | 2026-12-25T02-00-00Z | night | ${old} | ${old + 60} | 5 | `, `test | ok | ${old + 90} | 1 | 83 | 0 |  | `];
    fake.says.make = [...GOOD.slice(0, 7), LISTED[0], "part | missing | dokploy | dokploy | 0 | invalid page in block 0", ...LISTED.slice(1, 3), ...LISTED.slice(4, -1), ...before, "folder | 9000 | 20000 | other"];
    expect((await jobEnd(makeCopy("night").id))?.error).toBe("A copy was made, but the settings of all your apps couldn't be copied.");
    const kept = "The last complete copy is from December 25, 2:00 AM, and it is kept.";
    expect(listIncidents({ open: true })).toMatchObject([{ title: "The last copy isn't complete", detail: `The settings of all your apps couldn't be copied. Without them, only single apps can be put back from it, not everything. ${kept}` }]);
    fake.says.make = ["failed | room | 0 | 1 | 1"]; fake.code = 1;
    await jobEnd(makeCopy("night").id);
    expect(listIncidents({ open: true })).toMatchObject([{ title: "The last copy didn't work", detail: expect.stringMatching(/another disk\. The last complete copy is from December 25, 2:00 AM, and it is kept\.$/) }]);
  });

  it("that somebody stopped is nothing wrong, and isn't started again in the same night", async () => {
    fake.says.make = (signal) => new Promise((resolve) => signal!.addEventListener("abort", () => { fake.code = 143; resolve([`started | ${NIGHT} | night`]); }));
    const job = makeCopy("night");
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    expect(isBusy()).toBe(true);
    expect(() => testCopy(NIGHT)).toThrow();
    await expect(putBack(NIGHT, ["shop"])).rejects.toThrow("A copy is being made right now. Try again when that is done.");
    stopJob(job.id);
    expect(listJobs().at(-1)).toMatchObject({ state: "running", note: "Stopping" });
    expect(await jobEnd(job.id)).toMatchObject({ state: "stopped" });
    expect(isBusy()).toBe(false);
    expect(listIncidents({ open: true })).toEqual([]);
    expect(attempts()).toMatchObject([{ good: true }]);
  });

  it("that was cut off says what that means", async () => {
    fake.says.make = [`started | ${NIGHT} | night`]; fake.code = 137;
    expect((await jobEnd(makeCopy("night").id))?.error).toBe("It was cut off in the middle. That happens when the computer is switched off or runs out of memory.");
  });

  it("no incident when the nightly copies are switched off", async () => {
    changeSettings("backup", { on: false });
    fake.says.make = ["failed | docker | no route"]; fake.code = 1;
    expect((await jobEnd(makeCopy("owner").id))?.error).toBe("Docker, the program that runs everything here, didn't answer. Try again in a few minutes. The computer says: no route.");
    expect(listIncidents({ open: true })).toEqual([]);
  });
});

describe("putting back", () => {
  beforeEach(async () => {
    await jobEnd(makeCopy("night").id);
    fake.calls.length = 0;
    fake.says.before = ["started | 2026-12-26T09-00-00Z | before", "made | 2026-12-26T09-00-00Z | 5 | 0", ...LISTED];
    fake.says.one = [`from | ${NIGHT} | shop`, "testing | files |  | ", "doing | off | shop | ", "changed", "back | shop", ...LISTED];
  });

  it("copies how it is now, puts it back, and looks whether it works", async () => {
    const end = await jobEnd((await putBack(NIGHT, ["shop"])).id);
    expect(end).toMatchObject({ state: "done", note: "“Shop” is back. Safety copy ID: 2026-12-26T09-00-00Z" });
    expect(fake.calls).toEqual([{ words: ["make"], env: { REASON: "before", ONLY: "shop", FROM: NIGHT } }, { words: ["one", NIGHT, "shop"], env: undefined }]);
    expect(fake.look).toHaveBeenCalledTimes(1);
    expect(titles()[0]).toEqual(["Put “Shop” back as it was on December 26, 2:00 AM", "done", null]);
  });

  it("doesn't call an app back that isn't there, only what was saved in it", async () => {
    fake.services = fake.services.filter(({ appName }) => appName !== "shop");
    const end = await jobEnd((await putBack(NIGHT, ["shop"])).id);
    expect(end).toMatchObject({ state: "done", note: "What was saved in “Shop” is back, but the app itself isn't there. Safety copy ID: 2026-12-26T09-00-00Z" });
    expect(fake.look).not.toHaveBeenCalled();
    fake.services = [];
    fake.says.one = [`from | ${NIGHT} | shop shop-db`, "changed", "back | shop shop-db", ...LISTED];
    expect((await jobEnd((await putBack(NIGHT, ["shop", "shop-db"])).id))?.note).toBe("What was saved in “Shop” and “Shop database” is back, but the apps themselves aren't there. Safety copy ID: 2026-12-26T09-00-00Z");
  });

  it("says that nobody knows whether it works, if Dokploy doesn't answer afterwards", async () => {
    const { services } = fake;
    fake.says.one = async () => { fake.services = null!; return [`from | ${NIGHT} | shop`, "changed", "gone | shop", "back | shop", ...LISTED]; };
    const { state, error } = (await jobEnd((await putBack(NIGHT, ["shop"])).id))!;
    fake.services = services;
    expect([state, error]).toEqual(["failed", expect.stringMatching(/^What was saved in “Shop” is back, but Dokploy, .* doesn't answer\. So nobody knows whether it works\./)]);
    expect(titles()[0]).toEqual([expect.stringContaining("Put “Shop” back"), "failed", error]);
  });

  it.each([
    ["the assistant's memory", "switchyard-assistant", "“Your assistant’s memory and files” is back"],
    ["what somebody started by hand", "diary", "“diary” is back"],
  ])("doesn't look for an app in Dokploy behind %s", async (_, app, note) => {
    const all = [...LISTED, `part | volume | ${app} | ${app}-data | 300 | 420`];
    Object.assign(fake.says, { make: [...GOOD.slice(0, -LISTED.length), ...all], list: all, one: [`from | ${NIGHT} | ${app}`, "changed", `back | ${app}`, ...all] });
    await jobEnd(makeCopy("owner").id);
    expect(await jobEnd((await putBack(NIGHT, [app])).id)).toMatchObject({ state: "done", note: `${note}. Safety copy ID: 2026-12-26T09-00-00Z` });
  });

  it("nobody else touches it from the first moment until it is back, also not who shares its data", async () => {
    const held: unknown[] = [];
    fake.says.before = async () => { held.push(beingPutBack()); return ["made | 2026-12-26T09-00-00Z | 5 | 0", ...LISTED.map((line) => line.replace("| volume | shop |", "| volume | shop,shop-admin |"))]; };
    fake.says.one = async () => { held.push(beingPutBack()); return [`from | ${NIGHT} | shop`, "changed", "gone | shop", "back | shop", ...LISTED]; };
    // Its own start at the end isn't held up.
    fake.deploy.mockImplementation(async () => { held.push(beingPutBack()); return { ok: true, summary: "" }; });
    writeDown({ copies: listCopies().map((copy) => ({ ...copy, parts: copy.parts.map((part) => (part.name === "shop-data" ? { ...part, owner: "shop,shop-admin" } : part)) })), folder: { free: 1, size: 1, disk: "same" } });
    expect(await jobEnd((await putBack(NIGHT, ["shop"])).id)).toMatchObject({ state: "done" });
    expect(held).toEqual([["shop", "shop-admin"], ["shop", "shop-admin"], null]);
  });

  it("waits for nobody: what is being put online right now has to be there first", async () => {
    fake.updating = [{ appName: "shop", name: "Shop" }];
    await expect(putBack(NIGHT, ["shop"])).rejects.toThrow("“Shop” is being put online right now. Try again when that is done.");
    await expect(putBack(NIGHT, [])).rejects.toThrow("“Shop” is being put online right now.");
    expect(fake.calls).toEqual([]);
    expect(await jobEnd((await putBack(NIGHT, ["shop-db"])).id)).toBeTruthy();
  });

  it("works without Dokploy too: then this is what makes it well again", async () => {
    fake.dokployAnswers = false;
    fake.says.before = ["made | 2026-12-26T09-00-00Z | 5 | 0", ...LISTED]; fake.says.all = [`from | ${NIGHT}`, "changed", "back", ...LISTED];
    expect(await jobEnd((await putBack(NIGHT, [])).id)).toMatchObject({ state: "done", note: "Everything is back" });
  });

  it("changes nothing when how it is now can't be copied", async () => {
    fake.says.before = ["failed | room | 0 | 1 | 1"]; fake.code = 1;
    expect((await jobEnd((await putBack(NIGHT, ["shop"])).id))?.error).toMatch(/^Nothing was changed, because how it is now has to be copied first/);
    fake.code = 0; fake.says.before = ["started | x | before", "problem | volume | shop | shop-data | broken", "made | x | 5 | 1", ...LISTED];
    expect((await jobEnd((await putBack(NIGHT, ["shop"])).id))?.error).toMatch(/^Nothing was changed, .* and “Shop” couldn't be copied\./);
    expect(fake.calls.every(({ words }) => words[0] === "make")).toBe(true);
  });

  it("doesn't call something back of which nothing is there, although nobody knows its name", async () => {
    // Dokploy's part isn't in this copy, so nobody can say which apps there were.
    const some = LISTED.filter((line) => !line.startsWith("app"));
    writeDown({ copies: listCopies().map((copy) => ({ ...copy, apps: [] })), folder: { free: 1, size: 1, disk: "same" } });
    fake.services = [];
    fake.says.before = ["made | x | 5 | 0", ...some]; fake.says.one = [`from | ${NIGHT} | shop`, "changed", "gone | shop", "back | shop", ...some];
    expect((await jobEnd((await putBack(NIGHT, ["shop"])).id))?.note).toBe("What was saved in “shop” is back, but the app itself isn't there. Safety copy ID: x");
  });

  it("without a copy of what can't be read anymore, if the owner was told so", async () => {
    const before = (...missing: string[]) => { fake.says.before = [...missing.map((owner) => `problem | missing | ${owner} | ${owner}-data | damaged`), `made | x | 5 | ${missing.length}`, ...LISTED]; };
    fake.says.all = [`from | ${NIGHT}`, "changed", "back", ...LISTED];
    fake.readable = false;
    const end = async (without: string[]) => (await jobEnd((await putBack(NIGHT, [], without)).id))!;
    before("dokploy", "shop");
    expect((await end([])).error).toBe("Nothing was changed, because how it is now has to be copied first, and the settings of all your apps and “Shop” couldn't be copied. If you want to go on without that, put it back once more: this time you are asked about it.");
    // Something came on top that nobody told the owner.
    expect((await end(["dokploy"])).error).toMatch(/^Nothing was changed, because how it is now has to be copied first, and “Shop” couldn't be copied\./);
    expect(fake.calls.every(({ words }) => words[0] === "make")).toBe(true);
    before("dokploy");
    expect(await end(["dokploy"])).toMatchObject({ state: "done", note: "Everything is back" });
    expect(fake.calls.at(-1)).toMatchObject({ words: ["all", NIGHT], env: { BEFORE: "x" } });
  });

  it("a deleted app is put online again, after its database", async () => {
    fake.services = [];
    fake.says.before = ["failed | nothing"];
    const job = await putBack(NIGHT, ["shop", "shop-db"]);
    fake.services = [shop, { ...shop, id: "id-db", appName: "shop-db", name: "Shop database", kind: "database" }];
    fake.says.one = [`from | ${NIGHT} | shop | shop-db`, "changed", "gone | shop", "gone | shop-db", "back | shop | shop-db", ...LISTED];
    expect(await jobEnd(job.id)).toMatchObject({ state: "done", note: "“Shop” and “Shop database” are back" });
    expect(fake.deploy.mock.calls.map(([service]) => service.name)).toEqual(["Shop database", "Shop"]);
  });

  it("only what isn't there in Docker is put online again", async () => {
    fake.says.one = [`from | ${NIGHT} | shop | shop-db`, "changed", "gone | shop", "back | shop | shop-db", ...LISTED];
    await jobEnd((await putBack(NIGHT, ["shop", "shop-db"])).id);
    expect(fake.deploy.mock.calls.map(([service]) => service.name)).toEqual(["Shop"]);
    expect(fake.look.mock.calls.map(([service]) => service.name)).toEqual(["Shop database"]);
  });

  it("says what is there if it ended after the settings of a deleted app were back", async () => {
    fake.says.one = [`from | ${NIGHT} | shop`, "doing | settings | shop | ", "doing | off | shop | ", "failed | off | "]; fake.code = 1;
    const job = await putBack(NIGHT, ["shop"]);
    fake.code = 0; fake.says.before = ["failed | nothing"];
    expect((await jobEnd(job.id))?.error).toBe("Not everything could be switched off. Only the settings of “Shop” are back, not what was saved in it.");
  });

  it.each([[143, "It was stopped before it was done."], [255, "It was cut off in the middle. That happens when the computer is switched off or runs out of memory."]])("that ended early with %i says that nothing was changed", async (code, why) => {
    fake.says.one = async () => { fake.code = code; return [`from | ${NIGHT} | shop`, "testing | files |  | "]; };
    expect((await jobEnd((await putBack(NIGHT, ["shop"])).id))?.error).toBe(`${why} Nothing was changed.`);
  });

  it("says when the data is back and the app still doesn't work", async () => {
    fake.look.mockResolvedValue({ ok: false, short: "it isn't running" });
    expect((await jobEnd((await putBack(NIGHT, ["shop"])).id))?.error).toBe("“Shop” has its data back, but it doesn't work: it isn't running.");
    expect(titles()[0].slice(1)).toEqual(["failed", "“Shop” has its data back, but it doesn't work: it isn't running"]);
  });

  it("everything", async () => {
    let held: unknown;
    fake.says.all = async () => { held = beingPutBack(); return [`from | ${NIGHT}`, "changed", "newer | blog-1 | Blog", "back", ...LISTED]; };
    const end = await jobEnd((await putBack(NIGHT, [])).id);
    expect(end).toMatchObject({ state: "done", note: "Everything is back" });
    expect(held).toEqual([]);
    // The copy of how it was until now stays as long as not all of it is done.
    expect(fake.calls.map(({ words, env }) => [words[0], env?.ONLY, env?.BEFORE])).toEqual([["make", undefined, undefined], ["all", undefined, "2026-12-26T09-00-00Z"]]);
    expect(listActivity({ limit: 1 })[0]).toMatchObject({ title: "Put everything back as it was on December 26, 2:00 AM", detail: "Newer than the copy, so deleted: “Blog”" });
  });
});

describe("everything, when the power went off in the middle", () => {
  const cut = (done: string, why = "") => `unfinished | ${NIGHT} | 2026-12-26T09-00-00Z | ${seconds} | ${done}${why}`;
  const OPEN = { kind: "backup", title: "Putting everything back isn't finished" };
  beforeEach(async () => {
    await jobEnd(makeCopy("night").id);
    fake.calls.length = 0;
    fake.says.before = ["made | 2026-12-26T09-00-00Z | 5 | 0", ...LISTED];
  });
  /** Only that one ends badly: the copy from before is there. */
  const all = (code: number, ...lines: string[]) => { fake.says.all = async () => { fake.code = code; return [`from | ${NIGHT}`, "changed", ...lines]; }; };

  it.each([
    ["for the second time", 1, ["failed | cut", cut("files,app:shop-db", " | cut")], "The power went off while everything was being put back. Not everything is back yet."],
    ["and nobody knows more", 137, [cut("files,app:shop-db")], "It was cut off in the middle. That happens when the computer is switched off or runs out of memory. Not everything is back yet."],
    ["or Dokploy doesn't start", 1, ["failed | dokploy", cut("files,app:shop-db", " | dokploy")], "What was saved is back, but Dokploy, the program that runs your apps, doesn't start with it. Not everything is back yet."],
  ])("nobody says that it is back: %s", async (_, code, lines, why) => {
    all(code, ...lines);
    expect((await jobEnd((await putBack(NIGHT, [])).id))?.error).toBe(why);
    expect(titles().slice(0, 2)).toEqual([["Put everything back as it was on December 26, 2:00 AM", "failed", why], ["Putting everything back isn't finished", "failed", null]]);
    expect(listIncidents({ open: true })).toMatchObject([{ ...OPEN, detail: `${why} Still missing: “Shop”. Go on with it in Settings, under Backups.` }]);
    expect(unfinishedNow()).toEqual({ copy: NIGHT, at: seconds * 1000, before: null, why, back: ["Shop database"], missing: ["Shop"] });
  });

  it("the owner goes on with what is missing, without another copy, and then it is over", async () => {
    all(1, "failed | cut", cut("files,app:shop-db", " | cut"));
    await jobEnd((await putBack(NIGHT, [])).id);
    fake.calls.length = 0;
    let held: unknown;
    fake.says.all = async () => { held = beingPutBack(); fake.code = 0; return [`from | ${NIGHT}`, "back", ...LISTED]; };
    expect(await jobEnd((await goOn(NIGHT)).id)).toMatchObject({ state: "done", title: "Putting back what is missing", note: "Everything is back" });
    expect(held).toEqual([]);
    expect(fake.calls).toEqual([{ words: ["all", NIGHT], env: { ADDR: "", GO_ON: "1" } }]);
    expect(unfinishedNow()).toBeNull();
    expect(listIncidents({ open: true })).toEqual([]);
    await expect(goOn(NIGHT)).rejects.toThrow("There is nothing left to go on with.");
  });

  it("it is known after a new start as well, and stays known while other copies are made", async () => {
    fake.says.list = [...LISTED, cut("files,app:shop,app:shop-db")];
    await lookAgain();
    expect(unfinishedNow()).toMatchObject({ back: ["Shop", "Shop database"], missing: [] });
    fake.says.make = [...GOOD, cut("files,app:shop,app:shop-db")];
    await jobEnd(makeCopy("night").id);
    expect(listIncidents({ open: true })).toMatchObject([OPEN]);
    // A program that didn't get far enough to look says nothing about it.
    fake.says.make = ["failed | docker | no route"]; fake.code = 1;
    await jobEnd(makeCopy("night").id);
    expect(unfinishedNow()).not.toBeNull();
  });

  it("no other folder is chosen until then, or nobody would find what is missing", async () => {
    fake.says.list = [...LISTED, cut("files")];
    await lookAgain();
    fake.says.choose = ["folder | 9000 | 20000 | other"];
    await expect(tryFolder("/mnt/usb")).rejects.toThrow("Putting everything back isn't finished");
    expect(unfinishedNow()).not.toBeNull();
    // Without its copy nobody can go on with it.
    run("DELETE FROM backups");
    await tryFolder("/mnt/usb");
    expect(unfinishedNow()).toBeNull();
  });

  it("nothing is half done if it ended before the first file changed", async () => {
    fake.says.all = async () => { fake.code = 1; return [`from | ${NIGHT}`, "failed | off | "]; };
    expect((await jobEnd((await putBack(NIGHT, [])).id))?.error).toBe("Not everything could be switched off. Nothing was changed.");
    expect(unfinishedNow()).toBeNull();
    expect(listIncidents({ open: true })).toEqual([]);
  });

  it("what the program says of a part, and Switchyard's own notes, are missing until they had their turn", async () => {
    const more = [...LISTED, "part | notes | switchyard | switchyard-data | 5 | "];
    const list = [...more.filter((line) => !line.startsWith("folder")).sort((a, b) => Number(b.startsWith("copy")) - Number(a.startsWith("copy"))), "folder | 9000 | 20000 | other"];
    fake.says.list = [...list, cut("files,app:shop,app:shop-db,not:shop-data")];
    await lookAgain();
    expect(unfinishedNow()).toMatchObject({ back: ["Shop database"], missing: ["Shop", "Switchyard's own notes"] });
    fake.says.list = [...list, cut("files,app:shop,app:shop-db,later,notes")];
    await lookAgain();
    expect(unfinishedNow()).toMatchObject({ back: ["Shop", "Shop database", "Switchyard's own notes"], missing: [] });
  });
});

it("everything, with what isn't as it was, each in words that fit", async () => {
  await jobEnd(makeCopy("night").id);
  fake.says.before = ["made | 2026-12-26T09-00-00Z | 5 | 0", ...LISTED];
  fake.says.all = [`from | ${NIGHT}`, "changed", "problem | network |  | abc123 | no such network", "problem | app | shop | Shop | ", "problem | secret |  | dokploy | ", "problem | part |  | shop-db | the image isn't there", "problem | key |  |  | ", "back", ...LISTED];
  expect((await jobEnd((await putBack(NIGHT, [])).id))?.error).toBe("Not everything is back as it was: A private network is missing: no such network. “Shop” didn't start. Dokploy can't read its saved passwords. What “Shop database” had saved couldn't be put back yet: the image isn't there. The apps have to be started by hand, in Dokploy.");
});

describe("putting back what nobody had given storage", () => {
  const NAMELESS = "0".repeat(64);
  const listed = LISTED.map((line) => line.replace("| shop-data |", `| ${NAMELESS} |`));
  const noPlace = `problem | place |  | ${NAMELESS} | `;
  const back = [`from | ${NIGHT} | shop`, "changed", "back | shop", ...listed];
  const did = () => fake.calls.map(({ words, env }) => [env?.REASON ?? words[0], ...words.slice(["one", "all"].includes(words[0]) ? 2 : 1)].join(" "));
  const restore = async (...apps: string[]) => jobEnd((await putBack(NIGHT, apps)).id);
  beforeEach(async () => {
    Object.assign(fake.says, { make: [...GOOD.slice(0, -LISTED.length), ...listed], list: listed, before: ["made | x | 5 | 0", ...listed], one: back });
    await jobEnd(makeCopy("night").id);
    fake.calls.length = 0;
  });

  it("the app gets some first, after the copy of how it is now: Docker throws the rest away with its container", async () => {
    fake.nameless.shop = ["/data"];
    expect(await restore("shop")).toMatchObject({ state: "done", note: "“Shop” is back. Safety copy ID: x" });
    expect(did()).toEqual(["before", "storage shop", "one shop"]);
    expect(fake.keep).toHaveBeenCalledWith(expect.objectContaining({ appName: "shop", type: "application" }), ["/data"], { empty: true });
    // Now it has some.
    fake.calls.length = 0;
    await restore("shop");
    expect(did()).toEqual(["before", "one shop"]);
  });

  it.each([["was deleted", ["gone | shop"]], ["is off", []]])("an app that %s gets its data as soon as it has a place for it", async (_, gone) => {
    fake.nameless.shop = null;
    fake.deploy.mockImplementation(async () => { fake.calls.push({ words: ["deploy", "shop"] }); fake.nameless.shop = ["/data"]; return { ok: false, summary: "it doesn't start without its data" }; });
    const held: unknown[] = [];
    fake.says.one = async () => { held.push(beingPutBack()); return held.length === 1 ? [`from | ${NIGHT} | shop`, noPlace, "changed", ...gone, "back | shop", ...listed] : back; };
    expect(await restore("shop")).toMatchObject({ state: "done", note: "“Shop” is back. Safety copy ID: x" });
    expect(did()).toEqual(["before", "one shop", "deploy shop", "storage shop", "one shop"]);
    expect(held).toEqual([["shop"], ["shop"]]);
    expect(fake.look).toHaveBeenCalledTimes(1);
  });

  it("nobody calls it back when it can't get any", async () => {
    fake.nameless.shop = ["/data"];
    fake.keep.mockResolvedValue("saved");
    fake.deploy.mockResolvedValue({ ok: true, summary: "it opens" });
    expect((await restore("shop"))?.error).toBe("“Shop” is there again, but not all that was saved in it: it has no storage that stays. Add that on its page, under Volumes & mounts, and put it back once more.");
    expect(did()).toEqual(["before", "one shop", "one shop"]);
    fake.nameless.shop = null;
    fake.deploy.mockImplementation(async () => { fake.nameless.shop = ["/data"]; return { ok: true, summary: "it opens" }; });
    fake.keep.mockRejectedValue(new Refusal("Shop doesn't start with its new storage, so nothing was changed."));
    expect((await restore("shop"))?.error).toBe("“Shop” is online again, but without what was saved there. Shop doesn't start with its new storage, so nothing was changed.");
    expect(titles()[0][1]).toBe("failed");
  });

  it("a stack keeps its containers. Only when it was deleted it has to be there first", async () => {
    const stack = listed.map((line) => line.replace("| application |", "| compose |"));
    fake.services = [{ ...shop, kind: "compose" }];
    Object.assign(fake.says, { make: [...GOOD.slice(0, -LISTED.length), ...stack], list: stack, before: ["made | x | 5 | 0", ...stack], one: [...back.slice(0, 3), ...stack] });
    await jobEnd(makeCopy("night").id);
    fake.calls.length = 0;
    fake.nameless.shop = ["/data"];
    expect(await restore("shop")).toMatchObject({ state: "done" });
    expect(did()).toEqual(["before", "one shop"]);
    // It has changed since, and nothing in it has this folder anymore.
    fake.says.one = [`from | ${NIGHT} | shop`, noPlace, "changed", "back | shop", ...stack];
    expect((await restore("shop"))?.error).toBe("“Shop” is there again, but not all that was saved in it: some of that has no place in it anymore.");
    fake.calls.length = 0;
    fake.says.one = async () => (did().filter((one) => one === "one shop").length === 1 ? [`from | ${NIGHT} | shop`, noPlace, "changed", "gone | shop", "back | shop", ...stack] : [...back.slice(0, 3), ...stack]);
    expect(await restore("shop")).toMatchObject({ state: "done", note: "“Shop” is back. Safety copy ID: x" });
    expect(did()).toEqual(["before", "one shop", "one shop"]);
    expect(fake.deploy).toHaveBeenCalledTimes(1);
  });

  it("everything: these apps are done once more, or named", async () => {
    fake.nameless.shop = ["/data"];
    fake.says.all = [`from | ${NIGHT}`, "changed", noPlace, "back", ...listed];
    expect(await restore()).toMatchObject({ state: "done", note: "Everything is back" });
    expect(did()).toEqual(["before", "all", "storage shop", "one shop"]);
    // It has storage of its own by now, but nowhere this folder.
    expect((await restore())?.error).toBe("Not everything is back as it was: “Shop” is there without a part of what it had saved: that has no place in it anymore.");
    fake.nameless.shop = ["/data"];
    fake.says.one = [`from | ${NIGHT} | shop`, noPlace, "changed", "back | shop", ...listed];
    expect((await restore())?.error).toBe("Not everything is back as it was: “Shop” is there without a part of what it had saved: that has no place in it anymore.");
    fake.nameless.shop = ["/data"];
    fake.keep.mockRejectedValue(new Refusal("Shop doesn't start with its new storage, so nothing was changed."));
    expect((await restore())?.error).toBe("Not everything is back as it was: “Shop” is online, but without what was saved in it: Shop doesn't start with its new storage, so nothing was changed.");
  });
});

describe("at the start of Switchyard", () => {
  it("whoever is frozen goes on, before anything else", async () => {
    fake.wake.mockImplementation(async (keeper) => (keeper ? "nothing" : "woken"));
    await pickUp();
    expect(titles()).toEqual([["Woke the apps that were frozen for a copy", "done", null]]);
    expect(fake.calls).toEqual([{ words: ["list"], env: undefined }]);
    // Also when the program that copies is still busy.
    fake.wake.mockImplementation(async (keeper) => (keeper === "storage" ? "woken" : "nothing"));
    fake.before = { command: "make", reason: "night", startedAt: Date.now() }; fake.says.follow = GOOD;
    await pickUp();
    expect(titles().map(([title]) => title)).toEqual(["Made a copy of everything", "Woke an app that was frozen while it got storage", "Woke the apps that were frozen for a copy"]);
  });

  it("writes down that its own notes were put back: the notes themselves can't know that", async () => {
    await jobEnd(makeCopy("night").id);
    fake.before = { command: "notes", copy: NIGHT, apps: [], startedAt: Date.now() };
    fake.says.follow = [`from | ${NIGHT} | switchyard`, "doing | switchyard |  | ", "back | switchyard", ...LISTED];
    await pickUp();
    expect(titles()[0]).toEqual(["Put Switchyard's own notes back as they were on December 26, 2:00 AM", "done", null]);
    expect(listJobs().filter(({ kind }) => kind === "restore").at(-1)).toMatchObject({ state: "done", note: "Switchyard's own notes are back" });
  });

  it("hears what the program did meanwhile", async () => {
    fake.before = { command: "make", reason: "night", startedAt: Date.now() - 90_000 }; fake.says.follow = GOOD;
    await pickUp();
    expect(titles()).toEqual([["Made a copy of everything", "done", null]]);
    fake.before = { command: "all", startedAt: Date.now() - 90_000 }; fake.says.follow = [`from | ${NIGHT}`, "changed", "back", "problem | app | shop | Shop | ", ...LISTED];
    await pickUp();
    expect(titles()[0]).toEqual(["Put everything back as it was on December 26, 2:00 AM", "failed", "“Shop” didn't start"]);
    expect(listActivity({ limit: 1 })[0].ms).toBeGreaterThanOrEqual(90_000);
    let held: unknown;
    fake.before = { command: "one", copy: NIGHT, apps: ["shop"], startedAt: Date.now() - 90_000 }; fake.says.follow = async () => { held = beingPutBack(); return [`from | ${NIGHT} | shop`, "failed | off | "]; }; fake.code = 1;
    await pickUp();
    expect(held).toEqual(["shop"]);
    expect(titles()[0]).toEqual(["Put “Shop” back as it was on December 26, 2:00 AM", "failed", "Not everything could be switched off. Nothing was changed."]);
    fake.before = { command: "one", startedAt: Date.now() - 90_000 }; fake.says.follow = [`from | ${NIGHT} | shop`, "changed", "gone | shop", "back | shop", ...LISTED]; fake.code = 0;
    await pickUp();
    expect(fake.deploy).toHaveBeenCalledTimes(1);
    expect(titles()[0]).toEqual(["Put “Shop” back as it was on December 26, 2:00 AM", "done", null]);
    fake.before = { command: "make", reason: "before", startedAt: Date.now() - 90_000 }; fake.says.follow = ["started | 2026-12-26T09-00-00Z | before"];
    await pickUp();
    expect(titles()[0]).toEqual(["Didn't put anything back", "failed", "Switchyard was started again before anything was put back, so nothing was changed."]);
    expect(listJobs().at(-1)).toMatchObject({ kind: "restore", state: "failed", error: "Switchyard was started again before anything was put back, so nothing was changed." });
    // Cut off before it could say what it does.
    fake.before = { command: "make", reason: "night", startedAt: Date.now() - 90_000 }; fake.says.follow = []; fake.code = 137;
    await pickUp();
    expect(titles()[0].slice(0, 2)).toEqual(["Couldn't make a copy", "failed"]);
  });
});
