import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("dockerode", () => ({ default: class { info = async () => ({ OperatingSystem: "Debian" }); } }));
const now = vi.hoisted(() => ({ services: [] as object[] | null, dokploy: true }));
vi.mock("@/agent/lib/core/owner", () => ({ ownerOrRefusal: async (_: Request, { lastKnown = false } = {}) => (now.dokploy || lastKnown ? { email: "ada@example.test", name: "Ada", role: "owner" } : new Response(null, { status: 503 })) }));
vi.mock("@/agent/lib/backup/present", () => ({ settingsReadable: async () => now.services !== null }));
vi.mock("@/agent/lib/gateway/workspace", () => ({ systemWorkspace: async () => { if (!now.services) throw new Error("no answer"); return { services: now.services, projects: [] }; } }));
const work = vi.hoisted(() => ({ folderSeen: vi.fn((): object | null => null), judge: vi.fn(async () => {}), makeCopy: vi.fn(() => ({ id: "job" })), tryFolder: vi.fn(async () => {}), testCopy: vi.fn(() => ({ id: "job" })), putBack: vi.fn(async () => ({ id: "job" })), goOn: vi.fn(async () => ({ id: "job" })), unfinishedNow: () => null, isBusy: () => false, pickUp: async () => {} }));
vi.mock("@/agent/lib/backup/work", () => work);
const disk = vi.hoisted(() => vi.fn(async (): Promise<object | null> => ({ used: 60, total: 100 })));
vi.mock("@/agent/lib/watch/machine", () => ({ readDisk: disk }));
import { changeAssistant } from "@/agent/lib/assistant/change";
import { listActivity } from "@/agent/lib/core/activity";
import { run } from "@/agent/lib/core/db";
import { Refusal } from "@/agent/lib/core/route";
import { changeSettings, DEFAULT_SETTINGS, getSettings } from "@/agent/lib/core/settings";
import { writeDown } from "@/agent/lib/backup/copies";
import { GET as plan, POST as restore } from "./[id]/restore/route";
import { GET, PATCH } from "./route";

const change = async (body: unknown) => {
  const response = await PATCH(new Request("http://switchyard.test/api/agent/backups", { method: "PATCH", body: JSON.stringify(body) }));
  return { status: response.status, body: await response.json().catch(() => null) };
};
const written = () => listActivity({ limit: 9 }).map(({ title }) => title);

beforeEach(() => {
  run("DELETE FROM activity");
  changeSettings("backup", { ...DEFAULT_SETTINGS.backup, since: 1 });
  changeSettings("assistant", { timezone: "" });
  for (const one of [work.judge, work.tryFolder, work.putBack, work.goOn]) one.mockClear();
  work.tryFolder.mockResolvedValue(undefined);
  Object.assign(now, { services: [], dokploy: true });
});

describe("the free room where the copies are", () => {
  const free = async () => (await (await GET(new Request("http://switchyard.test/api/agent/backups"))).json()).place.free;

  it("is the one from now on this computer's own disk, and otherwise the one from the last look", async () => {
    expect(await free()).toBeNull();
    work.folderSeen.mockReturnValue({ disk: "same", free: 7, size: 100 });
    expect(await free()).toBe(40);
    disk.mockResolvedValueOnce(null);
    expect(await free()).toBe(7);
    work.folderSeen.mockReturnValue({ disk: "other", free: 7, size: 100 });
    expect(await free()).toBe(7);
    work.folderSeen.mockReturnValue(null);
  });
});

describe("the settings of the copies", () => {
  it("are changed one by one, and what counts is written down", async () => {
    expect((await change({ hour: 4 })).body.settings).toMatchObject({ on: true, hour: 4, keep: 7 });
    await change({ keep: 3 });
    expect((await change({ on: false })).body.next).toBeNull();
    expect(written()).toEqual(["Switched the nightly copies off", "The last 3 copies are kept now", "Copies are made at 4:00 AM now"]);
    expect(work.judge).toHaveBeenCalledTimes(1);
  });

  it.each([{ hour: 24 }, { hour: 2.5 }, { hour: "3" }, { keep: 0 }, { keep: 61 }, { on: "yes" }, { timezone: "Mars/Base" }, { folder: 7 }, { folder: "backups" }, { folder: "/etc/copies" }, { folder: "/mnt/../etc" }])("refuses %j and keeps what was there", async (body) => {
    const { status, body: told } = await change(body);
    expect(status).toBe(400);
    expect(told.error).toMatch(/\.$/);
    expect(getSettings("backup")).toEqual({ ...DEFAULT_SETTINGS.backup, since: 1 });
  });

  it("nobody missed a copy at an hour, or on a clock, that was only chosen now", async () => {
    for (const body of [{ hour: 5 }, { timezone: "Europe/Berlin" }]) {
      changeSettings("backup", { since: 1 });
      await change(body);
      expect(getSettings("backup").since).toBeGreaterThan(1);
    }
    changeSettings("backup", { since: 1 });
    await change({ timezone: "Europe/Berlin", hour: 5, keep: 2 });
    expect(getSettings("backup").since).toBe(1);
    // As long as they have no clock of their own, the assistant's is theirs.
    await changeAssistant({ timezone: "Asia/Tokyo" });
    expect(getSettings("backup").since).toBe(1);
    changeSettings("backup", { timezone: "" });
    await changeAssistant({ timezone: "America/New_York" });
    expect(getSettings("backup").since).toBeGreaterThan(1);
  });

  it("say whether anybody chose a clock yet", async () => {
    const get = async () => (await GET(new Request("http://switchyard.test/api/agent/backups"))).json();
    expect(await get()).toMatchObject({ zoneChosen: false });
    changeSettings("assistant", { timezone: "Asia/Tokyo" });
    expect(await get()).toMatchObject({ zoneChosen: true, zone: "Asia/Tokyo" });
    await change({ timezone: "Europe/Berlin" });
    expect(await get()).toMatchObject({ zoneChosen: true, zone: "Europe/Berlin" });
    expect(written()).toEqual([]);
  });

  it("another folder is tried before it is taken", async () => {
    work.tryFolder.mockRejectedValueOnce(new Refusal("Switchyard can't find the folder /mnt/usb. Is its disk plugged in?"));
    expect(await change({ folder: "/mnt/usb/" })).toMatchObject({ status: 400, body: { error: expect.stringContaining("plugged in") } });
    expect(getSettings("backup").folder).toBe("");
    expect((await change({ folder: "/mnt/usb/" })).body.settings.folder).toBe("/mnt/usb");
    expect(work.tryFolder).toHaveBeenLastCalledWith("/mnt/usb");
    expect(written()).toEqual(["Copies go to /mnt/usb now"]);
  });
});

describe("what no copy has", () => {
  beforeEach(() => {
    now.services = [{ appName: "shop", name: "Shop", kind: "application" }];
    changeSettings("backup", { unkept: [{ app: "shop", places: ["/srv/orders.txt"], more: 1 }, { app: "gone", places: ["/x"], more: 0 }] });
  });
  it("stands on the page", async () => {
    expect((await (await GET(new Request("http://switchyard.test/api/agent/backups"))).json()).unkept).toEqual([{ app: "shop", name: "Shop", where: "/srv/orders.txt and 1 more" }]);
  });
  it("stands in the question before something is put back, and is looked up for it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const id = "2026-12-26T02-00-00Z";
    writeDown({ copies: [{ id, reason: "night", startedAt: 1, finishedAt: 2, bytes: 3, only: [], parts: [{ kind: "volume", owner: "shop", name: "shop-data", bytes: 3, info: "1" }], apps: [{ app: "shop", kind: "application", id: "1", name: "Shop", project: "Home" }], test: null }], folder: { free: 1, size: 1, disk: "same" } });
    const { lines } = await (await plan(new Request("http://switchyard.test/x?app=shop"), { params: Promise.resolve({ id }) })).json();
    expect(lines.at(-1)).toBe("What “Shop” has saved outside of its storage gets lost, because it isn't in that copy. Switchyard couldn't find out whether there is something");
  });
});

describe("putting back", () => {
  const ask = async (body: unknown) => (await restore(new Request("http://switchyard.test/x", { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve({ id: "2026-12-26T02-00-00Z" }) })).status;
  it("some apps, or everything", async () => {
    expect(await ask({ apps: ["shop"] })).toBe(202);
    expect(work.putBack).toHaveBeenLastCalledWith("2026-12-26T02-00-00Z", ["shop"], []);
    expect(await ask({ everything: true, without: ["Shop"] })).toBe(202);
    expect(work.putBack).toHaveBeenLastCalledWith("2026-12-26T02-00-00Z", [], ["Shop"]);
    expect(await ask({ everything: true, without: "Shop" })).toBe(400);
  });
  it("also while Dokploy doesn't answer, but nothing else is changed then", async () => {
    Object.assign(now, { services: null, dokploy: false });
    const id = "2026-12-26T02-00-00Z", params = Promise.resolve({ id });
    writeDown({ copies: [{ id, reason: "night", startedAt: 1, finishedAt: 2, bytes: 3, only: [], parts: [{ kind: "dokploy", owner: "dokploy-postgres", name: "dokploy-postgres", bytes: 3, info: "" }], apps: [{ app: "shop", kind: "application", id: "1", name: "Shop", project: "Home" }], test: null }], folder: { free: 1, size: 1, disk: "same" } });
    expect((await (await GET(new Request("http://switchyard.test/api/agent/backups"))).json()).copies).toHaveLength(1);
    const { lines, without } = await (await plan(new Request("http://switchyard.test/x"), { params })).json();
    expect(without).toEqual(["dokploy"]);
    expect(lines.at(-1)).toBe("What your apps have saved outside of their storage gets lost. Which ones have, Switchyard can't say without Dokploy");
    expect(await ask({ everything: true, without })).toBe(202);
    expect((await change({ on: false })).status).toBe(503);
    expect(getSettings("backup").on).toBe(true);
  });
  it("or only what is missing since it was cut off", async () => {
    expect(await ask({ everything: true, goOn: true })).toBe(202);
    expect(work.goOn).toHaveBeenLastCalledWith("2026-12-26T02-00-00Z");
    expect(await ask({ apps: ["shop"], goOn: true })).toBe(202);
    expect(work.goOn).toHaveBeenCalledTimes(1);
    expect(work.putBack).toHaveBeenCalledTimes(1);
  });
  it.each([{}, { goOn: true }, { apps: [] }, { apps: "shop" }, { apps: [7] }, { apps: ["shop"], everything: true }, { everything: "yes" }])("never takes %j for everything", async (body) => {
    expect(await ask(body)).toBe(400);
    expect(work.putBack).not.toHaveBeenCalled();
  });
});
