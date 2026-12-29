import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const now = vi.hoisted(() => ({ services: [] as object[], projects: [{ projectId: "p1", name: "Home", environments: [] }], answers: true, left: [] as string[] }));
vi.mock("../dokploy", () => ({ withSystemSession: (work: () => unknown) => work(), loadWorkspace: async () => structuredClone(now) }));
vi.mock("./machine", () => ({ hasData: async (part: string) => now.left.includes(part), roomFor: async (_kit: string, parts: string[]) => ({ needs: Object.fromEntries(parts.map((part) => [part, { disk: 1, memory: 1 }])), free: { disk: 9, memory: 9 }, possible: true }) }));
vi.mock("./reach", async (original) => ({ ...await original<object>(), answersAt: async () => now.answers }));
vi.mock("./install", () => ({}));
vi.mock("../assistant/runtime", () => ({ refreshTools: async () => {} }));
vi.mock("./films-in", () => ({ closeUpload: async () => {} }));

import { closeDb } from "../core/db";
import { forgetWorkspace } from "../gateway/workspace";
import { changeKit, changePart } from "./state";
import { kitsView } from "./view";

const jellyfin = (more: object = {}) => ({
  id: "c1", kind: "compose", name: "Jellyfin", appName: "jellyfin-x1", projectId: "p1", projectName: "Home", status: "done",
  runtime: { health: "running", total: 1, running: 1 }, domains: [{ host: "films.192-168-1-20.sslip.io", https: false, port: 8096 }], ...more,
});
const here = (more: object = {}) => {
  changeKit("home", (kit) => { kit.projectId = "p1"; });
  changePart("films", { where: "here", state: "ready", composeId: "c1", appName: "jellyfin-x1", domain: { host: "films.192-168-1-20.sslip.io", https: false, certificateType: "none" }, folders: [{ name: "Videos", path: "/home/sam/Videos" }], screens: null, ids: {}, ...more });
};
const films = async () => { forgetWorkspace(); const [home] = (await kitsView()).kits; return { ...home.parts[0], needs: Object.keys(home.room.needs) }; };

beforeEach(() => { vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-secret"); closeDb(); Object.assign(now, { services: [jellyfin()], answers: true, left: [] }); });
afterEach(closeDb);

describe("what the page about the kits is told", () => {
  it("says what isn't there, what it takes, and whether an earlier one left something", async () => {
    now.left = ["papers"];
    const { kits } = await kitsView();
    expect(kits.map(({ id, parts }) => [id, ...parts.map(({ id: part, state, left }) => `${part} ${state}${left ? ", with data" : ""}`)])).toEqual([["home", "films none", "lights none"], ["office", "papers none, with data"]]);
    expect(Object.keys(kits[0].room.needs)).toEqual(["films", "lights"]);
  });

  it("gives the address, the page among the apps, and what to type into a television", async () => {
    here();
    expect(await films()).toMatchObject({ state: "ready", where: "here", url: "http://films.192-168-1-20.sslip.io", appId: "c1", trouble: "", starting: false, folders: [{ name: "Videos" }], needs: ["lights"], screens: "http://films.192-168-1-20.sslip.io" });
    here({ screens: "http://192.168.1.20:8096" });
    expect((await films()).screens).toBe("http://192.168.1.20:8096");
    // Nobody but this computer itself could open that one.
    here();
    now.services = [jellyfin({ domains: [{ host: "films.localhost", https: false, port: 8096 }] })];
    expect(await films()).toMatchObject({ url: "http://films.localhost", screens: null });
  });

  it("says when setting it up stopped halfway", async () => {
    here({ state: "making" });
    expect(await films()).toMatchObject({ state: "half", appId: "c1", url: null, needs: ["films", "lights"] });
    here({ state: "making", composeId: null });
    expect(await films()).toMatchObject({ state: "half", appId: null });
  });

  it("tells a fault from a start", async () => {
    here();
    now.services = [jellyfin({ runtime: { health: "not-running", total: 1, running: 0 } })];
    expect(await films()).toMatchObject({ trouble: "Jellyfin isn't running.", starting: false });
    now.services = [jellyfin({ status: "running" })];
    expect(await films()).toMatchObject({ trouble: "", starting: true });
    now.services = [jellyfin({ domains: [] })];
    expect((await films()).trouble).toMatch(/has no address anymore/);
    now.services = [jellyfin()];
    here({ refused: true });
    expect((await films()).trouble).toBe("It doesn't accept your assistant's key anymore.");
  });

  it("asks one of the owner's own whether it is there", async () => {
    changePart("films", { where: "elsewhere", state: "ready", address: "http://192.168.1.50:8096", call: "http://192.168.1.50:8096", name: "Attic", ids: {} });
    expect(await films()).toMatchObject({ state: "ready", where: "theirs", called: "Attic", url: "http://192.168.1.50:8096", appId: null, trouble: "" });
    changePart("films", { refused: true });
    expect((await films()).trouble).toBe("It doesn't accept your assistant's key anymore. Disconnect it, then connect it again with a new key.");
    now.answers = false;
    expect((await films()).trouble).toBe("It doesn't answer at http://192.168.1.50:8096 right now. Is it switched on?");
  });
});
