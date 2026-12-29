import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../assistant/engine", () => ({ report: vi.fn(async () => null) }));
vi.mock("./place", () => ({ placeOf: async () => ({ source: "/x", shown: "/var/lib/switchyard/backups", chosen: false, hidden: false }) }));
vi.mock("../loss", async (original) => ({ ...await original<object>(), whatGetsLost: async ({ appName }: { appName: string }) => (appName === fake.loses ? { state: "something", places: ["/srv/orders.txt"], more: 0 } : { state: "nothing", places: [], more: 0 }) }));
const fake = vi.hoisted(() => ({ loses: "", services: [] as Record<string, string>[], putBack: vi.fn(), makeCopy: vi.fn(), end: {} as Record<string, unknown> | null }));
vi.mock("../dokploy", () => ({ loadWorkspace: async () => ({ services: fake.services, projects: [] }), withSystemSession: (work: () => unknown) => work() }));
vi.mock("./work", async (original) => ({ ...await original<object>(), putBack: fake.putBack, makeCopy: fake.makeCopy }));
vi.mock("../core/jobs", async (original) => ({ ...await original<object>(), jobEnd: async () => fake.end }));
import { changeSettings, DEFAULT_SETTINGS } from "../core/settings";
import type { Actor } from "../core/types";
import { isFor } from "../gateway/registry";
import { forgetWorkspace } from "../gateway/workspace";
import { writeDown } from "./copies";
import { backupTools } from "./tools";
import type { Copy } from "./types";

const FRIDAY: Actor = { kind: "assistant", name: "Friday" };
const context = { actor: FRIDAY, signal: new AbortController().signal, note: vi.fn(), later: vi.fn(), fields: {} };
const [list, now, restore] = backupTools;
const copy = (id: string, change: Partial<Copy> = {}): Copy => ({
  id, reason: "night", startedAt: Date.parse(id.replace(/T(..)-(..)-(..)Z/, "T$1:$2:$3Z")), finishedAt: 1, bytes: 812e6, only: [],
  parts: [
    { kind: "database", owner: "shop-db", name: "shop-db", bytes: 50, info: "postgres" }, { kind: "volume", owner: "shop", name: "shop-data", bytes: 300, info: "1" }, { kind: "volume", owner: "diary", name: "diary-data", bytes: 300, info: "1" },
  ],
  apps: [["shop", "application", "Shop", "Home"], ["shop-db", "postgres", "Shop database", "Home"], ["diary", "application", "Diary", "Private"]].map(([app, kind, name, project]) => ({ app, kind, id: app, name, project })),
  test: { state: "ok", at: 1, servers: 1, tables: 83, files: 0, what: "", why: "" }, ...change,
});
const NEWEST = "2026-12-26T09-00-00Z"; const NIGHT = "2026-12-26T02-00-00Z"; const OLD = "2026-12-25T02-00-00Z";

beforeEach(() => {
  forgetWorkspace();
  fake.loses = "";
  changeSettings("assistant", { ...DEFAULT_SETTINGS.assistant });
  changeSettings("backup", { ...DEFAULT_SETTINGS.backup, timezone: "UTC" });
  fake.services = [
    { id: "1", appName: "shop", name: "Shop", kind: "application", projectId: "p", projectName: "Home", env: "postgresql://x@shop-db" },
    { id: "2", appName: "shop-db", name: "Shop database", kind: "database", engine: "postgres", projectId: "p", projectName: "Home", env: "" },
    { id: "3", appName: "diary", name: "Diary", kind: "application", projectId: "q", projectName: "Private", env: "" },
  ];
  writeDown({ copies: [copy(NEWEST, { reason: "before", only: ["shop"] }), copy(NIGHT, { test: { ...copy(NIGHT).test!, state: "failed", what: "shop-db" } }), copy(OLD)], folder: { free: 1, size: 1, disk: "same" } });
  fake.putBack.mockReset().mockResolvedValue({ id: "job" });
  fake.makeCopy.mockReset().mockReturnValue({ id: "job" });
  fake.end = { state: "done", note: "“Shop” is back" };
});

describe("what an assistant can do with the copies", () => {
  it("looks at them", async () => {
    const { text } = await list.run({}, context);
    expect(text).toContain("Every night at 3:00 AM (UTC) a copy of everything is made, and the last 7 are kept. They are kept in /var/lib/switchyard/backups.");
    expect(text).toContain(`- ${NEWEST}: December 26, 9:00 AM, how "Shop" was before something was put back, 812 MB, tested: 1 database with 83 tables put back and opened.`);
    expect(text).toContain("the test failed: “Shop database” couldn't be opened");
    expect(text).toContain('Can be put back: "Diary", "Shop", "Shop database"');
    changeSettings("backup", { on: false });
    expect((await list.run({}, context)).text).toContain("SWITCHED OFF");
    const left = (owner: string, name: string, kind: "missing" | "outside", info: string) => ({ kind, owner, name, bytes: 0, info });
    writeDown({ copies: [copy("2026-12-26T10-00-00Z", { parts: [left("diary", "diary-data", "missing", "?"), left("", "old-stuff", "outside", "big"), left("shop", "/srv/photos", "outside", "")] })], folder: { free: 1, size: 1, disk: "same" } });
    expect((await list.run({}, context)).text).toContain(". NOT in it: Diary. Left out, because it is big and belongs to no app: old-stuff");
  });

  it("tells what isn't in the last one, because it is outside of any storage", async () => {
    changeSettings("backup", { unkept: [{ app: "shop", places: ["/srv/orders.txt"], more: 0 }, { app: "diary", places: [], more: 0 }] });
    expect((await list.run({}, context)).text).toContain("\nThe last copy: What apps had saved outside of their storage isn't in it: Shop (/srv/orders.txt), Diary (Switchyard couldn't look into it). An app can also lose that when it stops or gets a new version, unless it gets storage for it.");
    changeSettings("assistant", { projects: ["q"] });
    expect((await list.run({}, context)).text).toContain("isn't in it: Diary (");
  });

  it("the question names what putting it back can't bring back", async () => {
    const before = await restore.plan!({ app: "shop" }, context);
    fake.loses = "shop";
    const plan = await restore.plan!({ app: "shop" }, context);
    expect(plan.lines).toEqual([...before.lines, "What “Shop” has saved in /srv/orders.txt gets lost, because it isn't in that copy"]);
    expect(plan.stamp).not.toBe(before.stamp);
  });

  it("asks before it puts something back, and takes the newest good copy and the database along", async () => {
    const plan = await restore.plan!({ app: "shop" }, context);
    expect(plan).toMatchObject({ risk: "danger", final: true, title: "Put “Shop” and “Shop database” back as they were on December 25, 2:00 AM", why: "What was saved in them since then will be gone.", target: { id: "1", kind: "application" } });
    expect((await restore.plan!({ app: "Shop", with_database: false }, context)).title).toBe("Put “Shop” back as it was on December 25, 2:00 AM");
    expect((await restore.plan!({ app: "Shop", copy: NEWEST, with_database: false }, context)).title).toBe("Put “Shop” back as it was on December 26, 9:00 AM");
    fake.end = { state: "done", note: `“Shop” is back. Safety copy ID: ${NEWEST}` };
    expect(await restore.run({ app: "shop" }, context)).toMatchObject({ ok: true, text: `DONE. Put “Shop” and “Shop database” back as they were on December 25, 2:00 AM: “Shop” is back. Safety copy ID: ${NEWEST}.` });
    expect(fake.putBack).toHaveBeenCalledWith(OLD, ["shop", "shop-db"]);
    fake.end = { state: "failed", error: "Nothing was changed." };
    expect(await restore.run({ app: "shop" }, context)).toMatchObject({ ok: false, text: "NOT DONE. Nothing was changed." });
  });

  it("takes the newest copy that is good for this app, whatever else is missing in it", async () => {
    const MIDDLE = "2026-12-25T12-00-00Z";
    const without = (owner: string, state: "ok" | "skipped" = "ok") => copy(MIDDLE, { parts: [...copy(MIDDLE).parts, { kind: "missing", owner, name: "x", bytes: 0, info: "" }], test: { ...copy(MIDDLE).test!, state } });
    const from = async (...copies: Copy[]) => { writeDown({ copies, folder: { free: 1, size: 1, disk: "same" } }); return (await restore.plan!({ app: "shop", with_database: false }, context)).title.split(" on ")[1]; };
    expect(await from(without("diary"), copy(OLD))).toBe("December 25, 12:00 PM");
    expect(await from(without("shop"), copy(OLD))).toBe("December 25, 2:00 AM");
    expect(await from(without("diary", "skipped"), copy(OLD))).toBe("December 25, 2:00 AM");
    // Better than nothing, and the question says that it wasn't tested.
    expect(await from(without("diary", "skipped"))).toBe("December 25, 12:00 PM");
  });

  it("finds an app that was deleted", async () => {
    fake.services = fake.services.slice(1); forgetWorkspace();
    expect((await restore.plan!({ app: "shop" }, context)).lines[0]).toMatch(/was deleted since/);
  });

  it("never puts everything back, nor something that isn't there", async () => {
    await expect(restore.plan!({ app: "everything" }, context)).rejects.toThrow(/Only the owner/);
    await expect(restore.plan!({ app: "blog" }, context)).rejects.toThrow(/no copy of anything called "blog"/);
    fake.services.push({ id: "4", appName: "wiki", name: "Wiki", kind: "compose", projectId: "p", projectName: "Home", env: "", composeFile: "services: { web: { volumes: [ ../files/data:/data ] } }" });
    forgetWorkspace();
    await expect(restore.plan!({ app: "wiki" }, context)).rejects.toThrow(/no copy of anything called "wiki"/);
    writeDown({ copies: [copy(OLD, { parts: [...copy(OLD).parts, { kind: "dokploy", owner: "dokploy-postgres", name: "dokploy-postgres", bytes: 9, info: "postgres" }] })], folder: { free: 1, size: 1, disk: "same" } });
    await expect(restore.plan!({ app: "wiki" }, context)).rejects.toThrow("What “Wiki” saves is in the folder beside its compose file (../files). That only comes back when everything is put back. The owner can do that in Settings under Backups.");
    await expect(restore.plan!({ app: "shop", copy: "2020-01-01T00-00-00Z" }, context)).rejects.toThrow(/There is no copy "2020/);
  });

  it("doesn't tell of projects it may not work in", async () => {
    changeSettings("assistant", { projects: ["p"] });
    expect((await list.run({}, context)).text).not.toMatch(/diary/i);
    await expect(restore.plan!({ app: "Diary" }, context)).rejects.toThrow(/There is no app called/);
    fake.services = fake.services.slice(0, 2); forgetWorkspace();
    await expect(restore.plan!({ app: "Diary" }, context)).rejects.toThrow(/There is no app called/);
    changeSettings("assistant", { projects: ["q"] });
    expect((await list.run({}, context)).text).not.toMatch(/shop/i);
  });

  it("copies everything only for those who may work everywhere", () => {
    expect(isFor(now, FRIDAY)).toBe(true);
    changeSettings("assistant", { projects: ["p"] });
    expect(backupTools.filter((one) => isFor(one, FRIDAY))).toEqual([list, restore]);
  });

  it("makes one", async () => {
    expect(await now.plan!({}, context)).toMatchObject({ risk: "change", title: "Make a copy of everything" });
    fake.end = { state: "done", note: "812 MB, tested" };
    expect(await now.run({}, context)).toMatchObject({ ok: true, summary: "Made a copy of everything: 812 MB, tested" });
    expect(fake.makeCopy).toHaveBeenCalledWith("owner");
  });
});
