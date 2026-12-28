import { beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../dokploy", () => ({ ENGINES: ["postgres"], withSystemSession: (work: () => unknown) => work(), loadWorkspace: async () => ({ services: [], projects: [] }) }));

import { closeDb } from "../core/db";
import { changeSettings } from "../core/settings";
import { offeredTools } from "../gateway/registry";
import "../gateway/tools";
import { kitsTools } from "./tools";
import { changeKit, changePart } from "./state";

beforeEach(() => { closeDb(); vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-secret"); });

const ready = { state: "ready", where: "here", ids: {}, composeId: "c", appName: "a", domain: { host: "a.localhost", https: false, certificateType: "none" }, folders: [], screens: null } as const;

it("offers a part's abilities from the moment it is ready until it is gone", () => {
  expect(kitsTools()).toEqual([]);
  changePart("papers", { ...ready, folders: [], state: "making" });
  expect(kitsTools()).toEqual([]);
  changePart("papers", { state: "ready" });
  expect(kitsTools().map(({ name }) => name)).toEqual(["papers_search", "papers_read", "papers_to_pay", "papers_file", "papers_add"]);
  changePart("papers", null);
  expect(kitsTools()).toEqual([]);
});

it("offers them only to an assistant that may work where the app is", async () => {
  changeKit("home", (kit) => { kit.projectId = "p1"; });
  changePart("films", { ...ready, folders: [] });
  changePart("lights", { state: "ready", where: "elsewhere", ids: {}, address: "http://192.168.1.9:8123", call: "http://192.168.1.9:8123", name: "Lake house" });
  const kinds = async (projects: "all" | string[]) => {
    changeSettings("assistant", { projects });
    const offered = await offeredTools({ actor: { kind: "assistant", name: "Friday" }, access: "work" });
    return [...new Set(offered.map(({ name }) => /^(home|films)_/.exec(name)?.[1]).filter(Boolean))].sort();
  };
  expect(await kinds("all")).toEqual(["films", "home"]);
  expect(await kinds(["p1"])).toEqual(["films"]);
  expect(await kinds(["p2"])).toEqual([]);
});

it("has thirteen, each short, clear, and with a plan if it changes something; none deletes", () => {
  for (const part of ["films", "lights", "papers"] as const) changePart(part, { ...ready, folders: [] });
  const tools = kitsTools();
  expect(tools).toHaveLength(13);
  expect(new Set(tools.map(({ name }) => name)).size).toBe(13);
  for (const { name, description, risk, plan, input } of tools) {
    expect(name).toMatch(/^(home|films|papers)(_[a-z]+)+$/);
    expect(description.length, name).toBeLessThan(260);
    expect(risk === "look" || plan, name).toBeTruthy();
    for (const key of input.required ?? []) expect(input.properties, name).toHaveProperty(key);
    expect(`${name} ${description}`).not.toMatch(/delet|remov/i);
  }
  // What a small model is told about, it can keep in mind.
  expect(tools.filter(({ advanced }) => advanced).map(({ name }) => name)).toEqual(["films_screens", "films_let_in"]);
});
