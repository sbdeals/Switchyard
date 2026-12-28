import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { closeDb, one } from "../core/db";
import { subscribe } from "../core/live";
import { secretInfo } from "../core/vault";
import { changeKit, changePart, forgetSecrets, kitState, ownSecret, partState, readSecret, readyParts, type Here } from "./state";

const here: Here = { where: "here", state: "making", composeId: null, appName: null, domain: { host: "films.localhost", https: false, certificateType: "none" }, folders: [], screens: null, ids: {} };

beforeEach(() => { vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-secret"); closeDb(); });

describe("the notebook of the kits", () => {
  it("keeps each part, and knows when all of a kit is ready", () => {
    expect(kitState("home")).toEqual({ projectId: null, parts: {}, place: null });
    changePart("films", here);
    changePart("films", { composeId: "c1" });
    expect(partState("films")).toEqual({ ...here, composeId: "c1" });
    expect(readyParts()).toEqual([]);
    changePart("lights", { where: "elsewhere", state: "ready", address: "http://a", call: "http://a", name: "Lake house", ids: {} });
    expect(readyParts()).toEqual(["lights"]);
    expect(one("SELECT state FROM kits WHERE id = 'home'")).toMatchObject({ state: "making" });
    changePart("films", { state: "ready" });
    expect(readyParts()).toEqual(["films", "lights"]);
    expect(one("SELECT state FROM kits WHERE id = 'home'")).toMatchObject({ state: "ready" });
  });

  it("leaves nothing behind when the last part and its project are gone, and tells the pages each time", () => {
    const heard: string[] = [];
    const stop = subscribe((event) => { if (event.type === "settings") heard.push(event.area); });
    changeKit("home", (kit) => { kit.projectId = "p1"; });
    changePart("films", here);
    changePart("films", null);
    expect(kitState("home").projectId).toBe("p1");
    changeKit("home", (kit) => { kit.projectId = null; });
    expect(one("SELECT * FROM kits")).toBeUndefined();
    expect(heard).toEqual(["kits", "kits", "kits", "kits"]);
    stop();
  });

  it("has a password in the vault before anybody uses it, and always the same one", () => {
    const password = ownSecret("films", "owner");
    expect(password).toMatch(/^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/);
    expect(ownSecret("films", "owner")).toBe(password);
    expect(ownSecret("papers", "owner")).not.toBe(password);
    expect(ownSecret("papers", "seal")).toMatch(/^[a-z2-9]{50}$/);
    forgetSecrets("films");
    expect(readSecret("films", "owner")).toBeNull();
    expect(secretInfo("kit.").map(({ name }) => name)).toEqual(["kit.papers.owner", "kit.papers.seal"]);
  });
});
