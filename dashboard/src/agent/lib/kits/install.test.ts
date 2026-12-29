import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../dokploy", async () => (await import("./pretend-yard")).dokploy);
vi.mock("../containers", async () => (await import("./pretend-yard")).containers);
vi.mock("./machine", async () => (await import("./pretend-yard")).machine);
vi.mock("../watch/page-check", async () => (await import("./pretend-yard")).pages);
vi.mock("../docker-tasks", () => ({ readRunState: async () => ({ reason: null }) }));
const refreshTools = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../assistant/runtime", () => ({ refreshTools }));

import type { pretendHomeAssistant, pretendJellyfin, pretendPaperless } from "../../../../door/pretend";
import { listActivity } from "../core/activity";
import { closeDb } from "../core/db";
import { jobEnd, listJobs, startJob, stopJob } from "../core/jobs";
import type { Actor } from "../core/types";
import { forgetWorkspace } from "../gateway/workspace";
import type { PartId } from "./catalogue";
import { installKit } from "./install";
import { dokploy, machine, reset, running, yard } from "./pretend-yard";
import { noticeRemoved, removeParts } from "./remove";
import { kitState, partState, readSecret, readyParts, type Here } from "./state";

const sam: Actor = { kind: "owner", name: "Sam" };
type Pretended<T extends (...args: never[]) => unknown> = Awaited<ReturnType<T>>;
const jellyfin = () => running.get("switchyard-films-config") as Pretended<typeof pretendJellyfin>;
const homeAssistant = () => running.get("switchyard-lights-config") as Pretended<typeof pretendHomeAssistant>;
const paperless = () => running.get("switchyard-papers-data") as Pretended<typeof pretendPaperless>;

const install = async (kit: "home" | "office", parts: PartId[]) => (await jobEnd((await installKit(kit, { parts, language: "en-US", timeZone: "Europe/Amsterdam" }, sam)).id))!;

const remove = async (part: PartId, data: boolean) => (await jobEnd(removeParts([part], { data }, sam).id))!;

beforeEach(async () => { vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-secret"); vi.stubEnv("SWITCHYARD_HOST_IP", ""); closeDb(); forgetWorkspace(); await reset(); refreshTools.mockClear(); });
afterEach(reset);

describe("setting a kit up", () => {
  it("gives each app its owner first and its address after that", async () => {
    const notes: string[] = [];
    yard.before = () => { const { progress, note } = listJobs().at(-1)!; notes.push(`${progress?.toFixed(2)} ${note}`); };
    expect(await install("home", ["films", "lights"])).toMatchObject({ state: "done", note: "Jellyfin and Home Assistant are ready" });
    expect(yard.calls).toEqual([
      "fetch jellyfin/jellyfin:12.4", "project Home", "app Jellyfin", "deploy Jellyfin", "set up films", "address films.localhost", "deploy Jellyfin with its address",
      "fetch ghcr.io/home-assistant/home-assistant:2026.12.3", "app Home Assistant", "deploy Home Assistant", "set up lights", "address lights.localhost", "deploy Home Assistant with its address",
    ]);
    expect(yard.apps.map(({ name, projectName }) => `${projectName}/${name}`)).toEqual(["Home/Jellyfin", "Home/Home Assistant"]);
    expect(readyParts()).toEqual(["films", "lights"]);
    expect(notes).toEqual(expect.arrayContaining(["0.04 Jellyfin: fetching it, 100 MB of 200 MB", "0.30 Jellyfin: starting it", "0.54 Home Assistant: fetching it, 100 MB of 200 MB"]));
    expect(yard.boxes).toEqual([]);
    expect(refreshTools).toHaveBeenCalledTimes(1);
    expect(listActivity({ limit: 9 }).map(({ title, result, actor }) => [title, result, actor.name])).toContainEqual(["Set up Jellyfin and Home Assistant", "done", "Sam"]);
  });

  it("keeps the passwords in the vault, and gives the tools a key with few rights", async () => {
    await install("home", ["films", "lights"]);
    const owner = jellyfin().state.users.find(({ Name }) => Name === "owner")!;
    expect(owner).toMatchObject({ password: readSecret("films", "owner") });
    expect(jellyfin().state.users.map(({ Name }) => Name)).toEqual(["owner", "Family", "switchyard"]);
    expect(homeAssistant().state.core).toMatchObject({ country: "NL", currency: "EUR", time_zone: "Europe/Amsterdam", unit_system: "metric" });
    expect(homeAssistant().state.http).toMatchObject({ trusted_proxies: ["172.16.0.0/12", "10.0.0.0/8", "192.168.0.0/16"] });
    expect(homeAssistant().state.keys.has(readSecret("lights", "key")!)).toBe(true);
    // What everybody may see of it has no key in it.
    const seen = JSON.stringify([listJobs(), listActivity({ limit: 20 }), kitState("home")]);
    for (const secret of ["owner", "key", "family", "familyKey"] as const) expect(seen).not.toContain(readSecret("films", secret));
  });

  it("sets the office up", async () => {
    expect(await install("office", ["papers"])).toMatchObject({ state: "done", note: "Paperless is ready" });
    expect(yard.apps[0].env).toContain('ADDRESS="http://papers.localhost"\n');
    expect(yard.apps[0].env).toContain('DATE_ORDER="DMY"\nLANGUAGE="eng"');
    expect(partState("papers")!.ids).toEqual({ amount: expect.any(Number), due: expect.any(Number), toPay: expect.any(Number) });
    expect(paperless().state.users.some(({ username }) => username === "switchyard")).toBe(true);
  });

  it.each(["fetch jellyfin/jellyfin:12.4", "app Jellyfin", "deploy Jellyfin", "set up films", "address films.localhost", "deploy Jellyfin with its address"])("goes on where it was stopped, at “%s”", async (step) => {
    yard.before = (now) => { if (now === step) stopJob(listJobs().at(-1)!.id); };
    expect(await install("home", ["films"])).toMatchObject({ state: "stopped" });
    expect(readyParts()).toEqual([]);
    expect(yard.boxes).toEqual([]);
    yard.before = () => {};
    expect(await install("home", ["films"])).toMatchObject({ state: "done" });
    expect(yard.projects).toHaveLength(1);
    expect(yard.apps).toHaveLength(1);
    expect(yard.apps[0].domains).toHaveLength(1);
    expect(jellyfin().state.users.filter(({ Name }) => Name === "owner")).toHaveLength(1);
    // Never with an address before somebody owns it.
    expect(yard.calls.findIndex((call) => call.startsWith("address"))).toBeGreaterThan(yard.calls.indexOf("set up films"));
  });

  it("says why an app didn't start, and in the owner's words that it couldn't be set up", async () => {
    yard.failWith = "failed to solve: no space left on device";
    expect((await install("home", ["films"])).error).toMatch(/^Jellyfin could not be started: /);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    yard.before = (step) => { if (step === "set up films") jellyfin().breakAt = "/Startup/RemoteAccess"; };
    expect((await install("home", ["films"])).error).toBe("Jellyfin is running, but it didn't let itself be set up. Press the button again: it goes on where it stopped.");
    expect(log.mock.calls.flat().join(" ")).toMatch(/setting up Jellyfin: .*500/);
    expect(yard.boxes).toEqual([]);
    expect(listActivity({ limit: 9 }).filter(({ result }) => result === "failed")).toHaveLength(2);
  });

  it("opens the door for televisions at home only when it has its owner, and never on a computer in the internet", async () => {
    vi.stubEnv("SWITCHYARD_HOST_IP", "192.168.1.20");
    await install("home", ["films"]);
    expect(yard.calls.filter((call) => call.startsWith("deploy"))).toEqual(["deploy Jellyfin", "deploy Jellyfin with its address and its door"]);
    expect(partState("films")).toMatchObject({ screens: "http://192.168.1.20:8096" });
    expect(yard.apps[0].env).toBe('HOME_ADDRESS="http://192.168.1.20:8096"');
    await reset(); closeDb(); forgetWorkspace();
    vi.stubEnv("SWITCHYARD_HOST_IP", "203.0.113.7");
    await install("home", ["films"]);
    expect(yard.apps[0].composeFile).not.toContain("ports");
    expect(partState("films")).toMatchObject({ screens: null });
  });

  it("does without that door when another program has it", async () => {
    vi.stubEnv("SWITCHYARD_HOST_IP", "192.168.1.20");
    yard.before = (step) => { if (step.endsWith("and its door")) yard.failWith = "Bind for 0.0.0.0:8096 failed: port is already allocated"; };
    expect(await install("home", ["films"])).toMatchObject({ state: "done" });
    expect(partState("films")).toMatchObject({ screens: null, state: "ready" });
    expect(yard.apps[0].env).toBe('HOME_ADDRESS="http://films.localhost"');
  });

  it("does nothing on a computer that can't do it", async () => {
    machine.roomFor.mockResolvedValueOnce({ needs: {}, free: { disk: 0, memory: 0 }, possible: true });
    await expect(installKit("home", { parts: ["films"] }, sam)).rejects.toThrow("Make room first.");
    await expect(installKit("home", { parts: ["papers"] }, sam)).rejects.toThrow("Choose at least one of them.");
    expect(yard.calls).toEqual([]);
  });

  it("takes an own project, whatever else is there with that name", async () => {
    yard.projects.push({ projectId: "theirs", name: "home", environments: [{ environmentId: "e0", name: "production", isDefault: true }] });
    yard.apps.push({ id: "c0", kind: "compose", name: "jellyfin", appName: "theirs-x1", projectId: "theirs", projectName: "home", environmentId: "e0", composeFile: "", composeType: "docker-compose", env: "", status: "done", domains: [] });
    await install("home", ["films"]);
    expect(yard.apps.map(({ name, projectName }) => `${projectName}/${name}`)).toEqual(["home/jellyfin", "Home kit/Jellyfin 2"]);
  });
});

describe("taking a kit off again", () => {
  it("keeps the data, and goes on with it when it is set up again", async () => {
    await install("home", ["films", "lights"]);
    const password = readSecret("films", "owner");
    expect(await remove("films", false)).toMatchObject({ state: "done", title: "Taking Jellyfin off", note: "Jellyfin is off. What is in it is still on this computer" });
    expect(yard.apps.map(({ name }) => name)).toEqual(["Home Assistant"]);
    expect(readyParts()).toEqual(["lights"]);
    expect(yard.volumes).toContain("switchyard-films-config");
    await install("home", ["films"]);
    expect(readSecret("films", "owner")).toBe(password);
    expect(jellyfin().state.users.filter(({ Name }) => Name === "owner")).toHaveLength(1);
    expect(yard.projects).toHaveLength(1);
  });

  it("deletes everything when the owner wants that, and the project when nothing is left in it", async () => {
    await install("office", ["papers"]);
    const password = readSecret("papers", "owner");
    expect(await remove("papers", true)).toMatchObject({ state: "done", note: "Paperless is gone, with everything that was in it" });
    expect([yard.apps, yard.projects, [...yard.volumes]]).toEqual([[], [], []]);
    expect(kitState("office")).toEqual({ projectId: null, parts: {}, place: null });
    expect(listActivity({ limit: 1 })[0]).toMatchObject({ title: "Took Paperless off, with everything in it", result: "done", actor: { name: "Sam" } });
    // A new one has nothing to do with the old one.
    expect(await install("office", ["papers"])).toMatchObject({ state: "done" });
    expect(readSecret("papers", "owner")).not.toBe(password);
  });

  it("goes on with an app that was put back from a copy, and never starts a second one on the same data", async () => {
    await install("office", ["papers"]);
    const [app] = yard.apps;
    const [project] = yard.projects;
    const password = readSecret("papers", "owner");
    await remove("papers", true);
    // It is back, with its old id, settings and data. Nobody told the notebook.
    app.domains[0].host = "post.localhost";
    yard.projects.push(project);
    yard.apps.push(app);
    await dokploy.composeAction(app.id, "deploy");
    const { env } = app;

    expect(await install("office", ["papers"])).toMatchObject({ state: "done" });
    expect([yard.apps.length, yard.projects.length]).toEqual([1, 1]);
    expect(kitState("office")).toMatchObject({ projectId: project.projectId, parts: { papers: { state: "ready", composeId: app.id, domain: { host: "post.localhost" } } } });
    expect(yard.apps[0].env).toBe(env);
    expect(readSecret("papers", "owner")).toBe(password);
  });

  it("changes nothing while something is put back: an app that was deleted is only there again at the end", async () => {
    let end = () => {};
    const back = startJob({ kind: "restore", subject: "paperless-x1", title: "Putting back Paperless" }, () => new Promise<string>((resolve) => { end = () => resolve("Paperless is back"); }));
    const wait = "Something is being put back from a copy right now. Try again when that is done.";
    await expect(installKit("office", { parts: ["papers"] }, sam)).rejects.toThrow(wait);
    expect(() => removeParts(["papers"], { data: true }, sam)).toThrow(wait);
    expect(yard.apps).toEqual([]);
    end();
    await jobEnd(back.id);
    expect(await install("office", ["papers"])).toMatchObject({ state: "done" });
  });

  it("deletes what is left together with an app that has it", async () => {
    await install("office", ["papers"]);
    const [app] = yard.apps;
    await remove("papers", false);
    yard.apps.push(app);
    expect(await remove("papers", true)).toMatchObject({ state: "done" });
    expect([yard.apps, [...yard.volumes]]).toEqual([[], []]);
  });

  it("takes both off at once, and says so", async () => {
    await install("home", ["films", "lights"]);
    expect(await jobEnd(removeParts(["films", "lights"], { data: true }, sam).id)).toMatchObject({ title: "Taking Jellyfin and Home Assistant off", note: "Jellyfin and Home Assistant are gone, with everything that was in them" });
    expect(listActivity({ limit: 1 })[0].title).toBe("Took Jellyfin and Home Assistant off, with everything in them");
    expect([yard.apps, yard.projects]).toEqual([[], []]);
  });

  it("leaves the project when the owner has put something else into it", async () => {
    await install("home", ["films"]);
    yard.apps.push({ ...yard.apps[0], id: "own", name: "Own app" });
    await remove("films", true);
    expect(yard.projects).toHaveLength(1);
  });

  it("notices when an app was removed in the yard", async () => {
    await install("home", ["films", "lights"]);
    refreshTools.mockClear();
    await noticeRemoved();
    expect(refreshTools).not.toHaveBeenCalled();
    yard.apps = yard.apps.filter(({ name }) => name !== "Jellyfin");
    await noticeRemoved();
    expect(readyParts()).toEqual(["lights"]);
    expect(refreshTools).toHaveBeenCalledTimes(1);
    // Its data is still there, and so is the password for it.
    expect(readSecret("films", "owner")).not.toBeNull();
    yard.apps = []; yard.projects = []; yard.volumes.clear();
    await noticeRemoved();
    expect(kitState("home")).toEqual({ projectId: null, parts: {}, place: null });
  });

  it("does one thing at a time", async () => {
    const tried: string[] = [];
    const refused = (work: () => unknown) => { try { work(); } catch (error) { tried.push((error as Error).message); } };
    yard.before = (step) => { if (step === "deploy Jellyfin") refused(() => removeParts(["films"], { data: true }, sam)); };
    await install("home", ["films", "lights"]);
    expect((partState("films") as Here).state).toBe("ready");

    let meanwhile: Promise<{ title: string }> | undefined;
    yard.before = (step) => {
      if (!step.startsWith("delete Jellyfin")) return;
      refused(() => removeParts(["lights"], { data: true }, sam));
      meanwhile = installKit("home", { parts: ["films"] }, sam);
    };
    await remove("films", true);
    // Pressing the button for setting up only shows what is going on.
    expect((await meanwhile)!.title).toBe("Taking Jellyfin off");
    expect(new Set(tried)).toEqual(new Set(["Home is being changed right now. Wait until that is done."]));
    expect(readyParts()).toEqual(["lights"]);
  });
});
