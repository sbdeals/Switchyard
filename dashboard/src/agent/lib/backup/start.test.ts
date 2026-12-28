import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const fake = vi.hoisted(() => ({
  attempts: [] as { startedAt: number; good: boolean; night: boolean }[],
  busy: false, inside: true, made: [] as number[], pickUp: vi.fn(async () => {}), end: null as (() => void) | null, owners: vi.fn(async () => {}),
}));
vi.mock("../core/owner", () => ({ forgetFormerOwners: fake.owners }));
vi.mock("../containers", () => ({ ownContainer: async () => (fake.inside ? { id: "me" } : null) }));
vi.mock("../core/jobs", () => ({ jobEnd: () => new Promise<void>((resolve) => { fake.end = () => { fake.busy = false; resolve(); }; }) }));
vi.mock("./copies", () => ({ attempts: () => fake.attempts }));
vi.mock("./work", () => ({
  isBusy: () => fake.busy, pickUp: fake.pickUp,
  makeCopy: () => { fake.made.push(Date.now()); fake.busy = true; fake.attempts.push({ startedAt: Date.now(), good: true, night: true }); return { id: "job" }; },
}));
import { changeSettings, DEFAULT_SETTINGS, getSettings } from "../core/settings";

const at = (time: string) => Date.parse(`2026-12-26T${time}Z`);
const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * 60_000);
let up = 0;
/** Like a computer that was switched on at this moment. */
async function switchOn(time: string) {
  vi.setSystemTime(at(time));
  up = at(time);
  delete (globalThis as { __switchyardCopyClock?: unknown }).__switchyardCopyClock;
  vi.resetModules();
  const start = await import("./start");
  start.startBackup();
  await vi.advanceTimersByTimeAsync(0);
  return start;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
  vi.spyOn(process, "uptime").mockImplementation(() => (Date.now() - up) / 1000);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  Object.assign(fake, { attempts: [], busy: false, inside: true, made: [], end: null });
  fake.pickUp.mockReset().mockResolvedValue(undefined);
  fake.owners.mockReset().mockResolvedValue(undefined);
  changeSettings("backup", { ...DEFAULT_SETTINGS.backup, hour: 3, timezone: "UTC", since: at("00:00") });
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe("the nightly copy", () => {
  it("is made at its hour, once", async () => {
    await switchOn("02:30:00");
    await minutes(29);
    expect(fake.made).toEqual([]);
    await minutes(2);
    expect(fake.made).toHaveLength(1);
    expect(new Date(fake.made[0]).toISOString()).toMatch(/T03:0[01]/);
    fake.end!();
    await minutes(600);
    expect(fake.made).toHaveLength(1);
  });

  it("that was missed is made as soon as the computer is on, and its apps had time to start", async () => {
    await switchOn("08:15:00");
    await minutes(4);
    expect(fake.made).toEqual([]);
    await minutes(2);
    expect(fake.made).toHaveLength(1);
  });

  it("isn't expected of the night before Switchyard was there", async () => {
    changeSettings("backup", { since: 0 });
    await switchOn("08:15:00");
    expect(getSettings("backup").since).toBe(at("08:15:00"));
    await minutes(30);
    expect(fake.made).toEqual([]);
  });

  it("waits until whatever else is done with the copies", async () => {
    fake.busy = true;
    await switchOn("08:00:00");
    await minutes(30);
    expect(fake.made).toEqual([]);
    fake.busy = false;
    await minutes(1);
    expect(fake.made).toHaveLength(1);
  });

  it("isn't made when it is switched off, or while somebody works on Switchyard itself", async () => {
    changeSettings("backup", { on: false });
    await switchOn("08:00:00");
    await minutes(30);
    changeSettings("backup", { on: true });
    fake.inside = false;
    await minutes(30);
    expect(fake.made).toEqual([]);
  });
});

describe("the start", () => {
  it("first wakes whoever is still frozen, and tries again until that worked", async () => {
    fake.pickUp.mockRejectedValueOnce(new Error("Docker isn't there yet"));
    await switchOn("08:00:00");
    expect(fake.pickUp).toHaveBeenCalledTimes(1);
    await minutes(1);
    expect(fake.pickUp).toHaveBeenCalledTimes(2);
    await minutes(3);
    expect(fake.pickUp).toHaveBeenCalledTimes(2);
  });

  it("has one clock, however often it is called", async () => {
    const { startBackup } = await switchOn("02:58:00");
    startBackup();
    startBackup();
    await minutes(10);
    expect(fake.made).toHaveLength(1);
  });
});

it("asks who still is an owner every five minutes, also while a copy is made, and sooner if nobody answered", async () => {
  await switchOn("08:00:00");
  fake.busy = true;
  await minutes(4);
  expect(fake.owners).toHaveBeenCalledTimes(1);
  await minutes(1);
  expect(fake.owners).toHaveBeenCalledTimes(2);
  fake.owners.mockRejectedValue(new Error("Dokploy isn't there"));
  await minutes(5);
  expect(fake.owners).toHaveBeenCalledTimes(3);
  await minutes(2);
  expect(fake.owners).toHaveBeenCalledTimes(5);
});

describe("the next one", () => {
  it("is now if one is missing, at the hour otherwise, and never when switched off", async () => {
    const { nextCopy } = await switchOn("08:00:00");
    expect(nextCopy()).toBe(at("08:00:00"));
    fake.attempts = [{ startedAt: at("07:06:00"), good: true, night: true }];
    expect(nextCopy()).toBe(Date.parse("2026-12-27T03:00:00Z"));
    changeSettings("backup", { on: false });
    expect(nextCopy()).toBeNull();
  });
});
