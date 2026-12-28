import { describe, expect, it } from "vitest";
import type { Incident } from "@/agent/lib/core/types";
import type { Service } from "@/agent/lib/dokploy";
import type { AppHealth, MachineStatus, Yard } from "@/agent/lib/watch-types";
import { cardState, fences, headline, meters, restOf, toneOf } from "./yard-state";

const app = (change: Partial<Service> = {}): Service => ({
  kind: "application", id: "a", name: "shop", description: null, appName: "shop-x", serverId: null, status: "done",
  projectId: "p", projectName: "Shop", environmentId: "e", environmentName: "production", dockerImage: "nginx", env: null,
  createdAt: null, cpuLimit: null, memoryLimit: null, replicas: 1, deployments: [], domains: [{ host: "shop.localhost" }],
  runtime: { health: "running", running: 1, total: 1, desired: 1 }, ...change,
} as unknown as Service);
const page = (change: Partial<NonNullable<AppHealth["page"]>> = {}, reach: AppHealth["reach"] = "home"): AppHealth => ({
  serviceId: "a", reach, page: { url: "http://shop", ok: true, status: 200, ms: 41.2, checkedAt: 0, ...change },
});
const inside: AppHealth = { serviceId: "a", page: null, reach: "inside" };
const broken = page({ ok: false, status: 500, problem: "Its page answers with an error (500)." });
const wrong = (kind: Incident["kind"], title: string, about: string | null = "a"): Incident => ({
  id: `trouble_${kind}`, kind, state: "open", title, detail: "", target: about ? { kind: "service", id: about, name: "shop" } : null,
  openedAt: 0, updatedAt: 0, closedAt: null, conversationId: null,
});
const unknown: MachineStatus = { cpu: null, memory: null, disk: null, gpu: null, temperature: null, uptime: null };
const yard = (health: AppHealth | null, change: Partial<Yard> = {}): Yard => ({ health: health ? { a: health } : {}, walled: [], ignored: [], problems: [], machine: unknown, ...change });
const nobody = { working: false, waiting: false, name: "Friday" };
const card = (service: Service, data: Yard | null, now = nobody) => cardState(service, data, now);

describe("the card of an app", () => {
  it("says whether its page really opens, and who can open it", () => {
    expect(card(app(), yard(page()))).toEqual({ tone: "ok", line: "Its page opens · 41 ms", who: "Only in your own network", everyone: false });
    expect(card(app(), yard(page({}, "public")))).toMatchObject({ who: "Everyone can open it", everyone: true });
    expect(card(app(), yard(page({}, "computer")))).toMatchObject({ who: "Only on this computer" });
    expect(card(app(), yard(broken))).toMatchObject({ tone: "bad", line: "Its page answers with an error (500)" });
    // An app without a page at its address isn't broken.
    expect(card(app(), yard(page({ status: 404, problem: "Its page answers, but there is nothing at its start address (404)." }))))
      .toMatchObject({ tone: "ok", line: "Its page answers, but there is nothing at its start address (404)" });
  });

  it("only speaks of a wall where there is one", () => {
    const database = app({ domains: [] } as Partial<Service>);
    expect(card(database, yard(inside, { walled: ["p"] }))).toMatchObject({ tone: "ok", line: "Running", who: "Only inside Shop" });
    expect(card(database, yard(inside))).toMatchObject({ tone: "ok", line: "Running", who: "Only for your other apps" });
    const switchedOff = app({ domains: [{ host: "shop.localhost", off: true }] } as Partial<Service>);
    expect(card(switchedOff, yard(inside))).toMatchObject({ tone: "ok", line: "Running", who: "Only for your other apps" });
  });

  it("never shows as fine what nobody could look at", () => {
    expect(card(app(), yard(null))).toMatchObject({ tone: "off", line: "Running, its page isn't checked yet" });
    expect(card(app(), null)).toMatchObject({ tone: "off" });
    const silent = app({ runtime: undefined, domains: [] } as Partial<Service>);
    expect(card(silent, yard(inside))).toMatchObject({ tone: "off", line: "Its state can't be seen right now" });
    expect(card({ ...silent, serverId: "far" } as Service, yard(inside))).toMatchObject({ tone: "off", line: "On another computer, not watched from here" });
  });

  it("gives an app the time to start", () => {
    expect(card(app(), yard(page({ ok: false, status: 502, problem: "Its page doesn't answer (502).", settling: true })))).toMatchObject({ tone: "busy", line: "Its page doesn't open yet" });
    expect(card(app({ status: "running", runtime: { health: "not-running", running: 0, total: 0 } } as Partial<Service>), yard(null))).toMatchObject({ tone: "busy", line: "Being put online…" });
    expect(card(app({ status: "running" }), yard(page()))).toMatchObject({ tone: "busy", line: "Being updated…" });
  });

  it("stays calm while somebody holds an app, as for a copy of its saved data", () => {
    const silent = { ...page({ ok: false, status: null, problem: "Its page doesn't answer within 5 seconds.", settling: true }), held: true };
    expect(card(app(), yard(silent))).toMatchObject({ tone: "busy", line: "On hold for a moment" });
    const off = app({ runtime: { health: "not-running", running: 0, total: 2 } } as Partial<Service>);
    expect(card(off, yard(silent))).toMatchObject({ tone: "busy", line: "On hold for a moment" });
    expect(card(off, yard({ ...inside, held: true }))).toMatchObject({ tone: "busy", line: "On hold for a moment" });
    const half = app({ runtime: { health: "degraded", running: 1, total: 2 } } as Partial<Service>);
    expect(card(half, yard({ ...page(), held: true }))).toMatchObject({ tone: "busy", line: "On hold for a moment" });
    // Somebody stopped that part long ago and knows it.
    expect(card(half, yard({ ...page(), stopped: true }))).toMatchObject({ tone: "off", line: "1 of 2 parts running" });
    // What still works isn't on hold.
    expect(card(app(), yard({ ...page(), held: true }))).toMatchObject({ tone: "ok" });
  });

  it("puts what the owner must do before what the assistant does, and that before the rest", () => {
    expect(card(app(), yard(broken), { ...nobody, working: true })).toMatchObject({ tone: "busy", line: "Friday is on it" });
    expect(card(app(), yard(broken), { ...nobody, working: true, waiting: true })).toMatchObject({ tone: "wait", line: "Waiting for your OK" });
  });

  it("tells stopped from broken", () => {
    const stopped = app({ status: "idle", runtime: { health: "not-running", running: 0, total: 0, desired: 0 } } as Partial<Service>);
    expect(card(stopped, yard(null))).toEqual({ tone: "off", line: "Stopped" });
    expect(card(app({ status: "idle", runtime: { health: "not-running", running: 0, total: 0 } } as Partial<Service>), yard(null))).toEqual({ tone: "off", line: "Not online yet" });
    expect(card(app({ runtime: { health: "not-running", running: 0, total: 1, desired: 1 } } as Partial<Service>), yard(page()))).toMatchObject({ tone: "bad", line: "Not running" });
    // Its first start failed, so there is nothing that could run.
    expect(card(app({ status: "error", runtime: { health: "not-running", running: 0, total: 0 } } as Partial<Service>), yard(null))).toMatchObject({ tone: "bad", line: "Couldn't be put online" });
    expect(card(app({ runtime: { health: "degraded", running: 1, total: 3 } } as Partial<Service>), yard(page()))).toMatchObject({ tone: "bad", line: "1 of 3 parts running" });
  });

  it("names the cause and not only what follows from it", () => {
    expect(card(app(), yard(broken, { problems: [wrong("crash", "“shop” keeps stopping")] }))).toMatchObject({ tone: "bad", line: "Keeps stopping" });
    // Also while it happens to run.
    expect(card(app(), yard(page(), { problems: [wrong("memory", "“shop” ran out of memory")] }))).toMatchObject({ tone: "bad", line: "Ran out of memory" });
    expect(card(app(), yard(broken, { problems: [wrong("page", "“shop” doesn't show its page")] }))).toMatchObject({ tone: "bad", line: "Its page answers with an error (500)" });
    // It still opens, but somebody has to do something.
    expect(card(app(), yard(page(), { problems: [wrong("certificate", "The certificate of shop.example.com ends in 3 days")] })))
      .toMatchObject({ tone: "wait", line: "The certificate of shop.example.com ends in 3 days" });
    expect(card(app(), yard(page(), { problems: [wrong("crash", "“news” keeps stopping", "b")] })).tone).toBe("ok");
    // Whatever began last: that it doesn't work is what counts.
    const both = [wrong("certificate", "The certificate of www.example.com ends in 3 days"), wrong("crash", "“shop” keeps stopping")];
    for (const problems of [both, both.toReversed()]) expect(card(app(), yard(page(), { problems }))).toMatchObject({ tone: "bad", line: "Keeps stopping" });
  });

  it("is amber while something still works, and red when it doesn't", () => {
    const ends = wrong("certificate", "The certificate of shop.example.com ends in 5 days");
    const ended = wrong("certificate", "The certificate of shop.example.com has ended");
    expect(toneOf(ends, yard(page(), { problems: [ends] }))).toBe("wait");
    expect(toneOf(ended, yard(broken, { problems: [ended] }))).toBe("bad");
    for (const kind of ["disk", "backup"] as const) expect(toneOf(wrong(kind, "", null), yard(null))).toBe("wait");
    for (const kind of ["crash", "page", "memory"] as const) expect(toneOf(wrong(kind, "", null), yard(null))).toBe("bad");
    expect(toneOf({ ...wrong("crash", ""), mended: true }, yard(page()))).toBe("ok");
  });

  it("doesn't raise its voice about what the owner knows already", () => {
    expect(card(app(), yard(broken, { ignored: ["a"] }))).toMatchObject({ tone: "off", line: "Its page answers with an error (500)" });
  });
});

describe("the yard", () => {
  it("draws a fence around each project that has apps", () => {
    const projects = [{ projectId: "p", name: "Shop", environments: [] }, { projectId: "q", name: "Empty", environments: [] }];
    expect(fences(projects, [app()], ["p"])).toMatchObject([{ id: "p", name: "Shop", walled: true, services: [{ id: "a" }] }]);
  });

  it("sums it up in one sentence", () => {
    const disk = wrong("disk", "The disk is almost full", null);
    const other = app({ id: "b", name: "news" });
    expect(headline([], null)).toEqual({ ok: true, text: "Nothing is online yet." });
    expect(headline([app()], yard(page()))).toEqual({ ok: true, text: "Everything is running." });
    expect(headline([app()], yard(broken))).toEqual({ ok: false, text: "shop needs a look.", about: "shop" });
    expect(headline([app()], yard(broken, { ignored: ["a"] }))).toEqual({ ok: true, text: "Nothing new to report." });
    expect(headline([app(), other], yard(broken, { ignored: ["a"] }))).toEqual({ ok: true, text: "Everything but shop is running." });
    // It runs again, but may stop again any time.
    expect(headline([app()], yard(page(), { ignored: ["a"] }))).toEqual({ ok: true, text: "Everything is running." });
    // It was started again, but whether that helped isn't known yet.
    const starting = page({ ok: false, status: 502, problem: "Its page doesn't answer (502).", settling: true });
    expect(headline([app()], yard(starting))).toEqual({ ok: true, text: "Everything is running." });
    expect(headline([app()], yard(starting, { problems: [wrong("page", "“shop” doesn't open")] }))).toEqual({ ok: false, text: "shop needs a look.", about: "shop" });
    // The apps run, but not for long.
    expect(headline([app()], yard(page(), { problems: [disk] }))).toEqual({ ok: false, text: "This computer needs a look.", about: "this computer" });
    expect(headline([], yard(null, { problems: [disk] })).ok).toBe(false);
    // It runs again, and only has to prove that it stays on.
    const crash = wrong("crash", "“shop” keeps stopping");
    const mended = { ...crash, mended: true };
    expect(headline([app()], yard(page(), { problems: [crash] }))).toMatchObject({ ok: false, text: "shop needs a look." });
    expect(headline([app()], yard(page(), { problems: [mended] }))).toEqual({ ok: true, text: "Everything is running." });
    expect(headline([app()], yard(page(), { problems: [mended, disk] }))).toMatchObject({ ok: false, text: "This computer needs a look." });
    expect(card(app(), yard(page(), { problems: [mended] }))).toMatchObject({ tone: "ok", line: "Its page opens · 41 ms" });
    expect(headline([app()], yard(broken, { problems: [disk] }))).toEqual({ ok: false, text: "shop and this computer need a look.", about: "shop and this computer" });
    expect(headline([app(), other], { ...yard(broken), health: { a: broken, b: broken } })).toEqual({ ok: false, text: "2 apps need a look.", about: "my apps" });
    // Nothing leads to the pages any more. That is one problem, and none of the apps can help it.
    const nowhere = page({ ok: false, status: null, problem: "No address works right now." });
    const router = wrong("page", "No page opens right now", null);
    expect(card(app(), yard(nowhere, { problems: [router] }))).toMatchObject({ tone: "bad", line: "No address works right now" });
    expect(headline([app(), other], { ...yard(null, { problems: [router] }), health: { a: nowhere, b: nowhere } })).toEqual({ ok: false, text: "This computer needs a look.", about: "this computer" });
    // Before the yard is there, the list of apps knows some of it.
    const failed = app({ status: "error", runtime: { health: "not-running", running: 0, total: 0, desired: 1 } } as Partial<Service>);
    expect(headline([failed, failed], null)).toMatchObject({ ok: false, text: "2 apps need a look." });
    expect(headline([app({ runtime: undefined, domains: [] } as Partial<Service>)], yard(inside))).toEqual({ ok: true, text: "Not everything can be seen right now." });
  });
});

describe("the sentence under the greeting, when not everything is on", () => {
  const off = (change: Partial<Service> = {}) => app({ status: "idle", runtime: { health: "not-running", running: 0, total: 0, desired: 0 }, ...change } as Partial<Service>);
  const text = (services: Service[], data = yard(null)) => { const { ok, text } = headline(services, data); expect(ok).toBe(true); return text; };
  const news = app({ id: "b", name: "news" });

  it("doesn't call running what was stopped", () => {
    expect(text([off()])).toBe("shop is stopped.");
    expect(text([off(), news])).toBe("Everything but shop is running.");
    expect(text([off(), off({ id: "c" }), news])).toBe("All but 2 apps are running.");
    expect(text([off(), off({ id: "c" })])).toBe("Nothing is online right now.");
    // Somebody stopped one of its parts.
    const half = app({ runtime: { health: "degraded", running: 1, total: 2 } } as Partial<Service>);
    expect(text([half, news], yard({ ...page(), stopped: true }))).toBe("Everything but shop is running.");
  });

  it("says what isn't online yet, and what is on its way", () => {
    const never = off({ runtime: { health: "not-running", running: 0, total: 0 } } as Partial<Service>);
    expect(text([never])).toBe("Nothing is online yet.");
    expect(text([never, news])).toBe("Everything but shop is running.");
    expect(text([never, off({ id: "c" })])).toBe("Nothing is online right now.");
    const coming = off({ status: "running", runtime: { health: "not-running", running: 0, total: 0 } } as Partial<Service>);
    expect(text([coming])).toBe("shop is being put online.");
    expect(text([coming, { ...coming, id: "c" }, news])).toBe("2 apps are being put online.");
    // The old version answers until the new one does.
    expect(text([app({ status: "running" })])).toBe("Everything is running.");
  });
});

describe("this computer", () => {
  const machine: MachineStatus = {
    cpu: { used: 0.976, cores: 4 }, memory: { used: 10.4e9, total: 16.9e9 }, disk: { used: 60e9, total: 74e9 },
    gpu: { name: "RTX 4090", used: 0.351, memoryUsed: 4e9, memoryTotal: 24e9, temperature: 61 }, temperature: 52.4, uptime: 3 * 3600 + 60,
  };

  it("says how much is used, and a busy processor is not a problem", () => {
    expect(meters(yard(null, { machine }))).toEqual([
      { label: "Processor", value: "98%", share: 0.976, tone: "ok" },
      { label: "Memory", value: "9.7 of 16 GB", share: 10.4 / 16.9, tone: "ok" },
      { label: "Disk", value: "14 GB free", share: 60 / 74, tone: "ok" },
      { label: "Graphics card", value: "35%", share: 0.351, tone: "ok" },
    ]);
    expect(restOf(machine)).toBe("Processor 52 °C, graphics card 61 °C · on for 3 hours");
    expect(meters(yard(null, { machine: { ...machine, memory: { used: 700 * 2 ** 20, total: 2 * 2 ** 30 } } }))[1].value).toBe("700 MB of 2 GB");
  });

  it("says unknown, and never leaves it out", () => {
    expect(meters(yard(null)).map(({ label, value, share }) => [label, value, share])).toEqual([["Processor", "unknown", null], ["Memory", "unknown", null], ["Disk", "unknown", null]]);
    expect(restOf(unknown)).toBe("Graphics card and temperature unknown");
    expect(restOf({ ...unknown, temperature: 48 })).toBe("Temperature 48 °C · graphics card unknown");
    expect(restOf({ ...unknown, gpu: { ...machine.gpu!, temperature: null } })).toBe("Temperature unknown");
    // A card that tells its name only.
    expect(meters(yard(null, { machine: { ...unknown, gpu: { name: "Radeon", used: null, memoryUsed: null, memoryTotal: null, temperature: null } } })).at(-1)).toMatchObject({ value: "Radeon", share: null });
    expect(meters(yard(null, { machine: { ...unknown, gpu: { name: "Radeon", used: null, memoryUsed: 6 * 2 ** 30, memoryTotal: 24 * 2 ** 30, temperature: null } } })).at(-1)).toMatchObject({ value: "6 of 24 GB", share: 0.25 });
  });

  it("says when it only sees a share of the computer", () => {
    expect(restOf({ ...unknown, uptime: 90 * 86_400, within: "Docker Desktop" })).toBe("Only the share of Docker Desktop · graphics card and temperature unknown · on for 90 days");
  });

  it("changes color only when something is wrong", () => {
    const tones = (problems: Incident[]) => meters(yard(null, { machine, problems })).map(({ tone }) => tone);
    expect(tones([wrong("disk", "The disk is almost full", null)])).toEqual(["ok", "ok", "wait", "ok"]);
    expect(tones([wrong("memory", "This computer ran out of memory", null)])).toEqual(["ok", "bad", "ok", "ok"]);
    expect(tones([wrong("memory", "“shop” ran out of memory")])).toEqual(["ok", "ok", "ok", "ok"]);
  });
});
