import type * as Http from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const router = vi.hoisted(() => ({ port: 0 }));
vi.mock("node:http", async (original) => {
  const http = await original<typeof Http>();
  return { ...http, request: (options: Http.RequestOptions) => http.request({ ...options, ...(options.port === 80 && { hostname: "127.0.0.1", port: router.port }) }) };
});
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));
vi.mock("../dokploy", () => ({ ENGINES: ["postgres"], withSystemSession: (work: () => unknown) => work(), loadWorkspace: async () => ({ services: [], projects: [] }) }));

import { pretendJellyfin } from "../../../../door/pretend";
import { listApprovals } from "../core/approvals";
import { closeDb } from "../core/db";
import { changeSettings } from "../core/settings";
import type { Actor } from "../core/types";
import { offeredTools } from "../gateway/registry";
import { answerApproval, callTool } from "../gateway/run";
import "../gateway/tools";
import { lookForFilms } from "./films";
import { changePart, keepSecret } from "./state";

const friday: Actor = { kind: "assistant", name: "Friday", conversationId: "talk_1" };
const MINUTE = 600_000_000;
const FILMS = [
  { Id: "boat", Name: "The Paper Boat", ProductionYear: 2026, RunTimeTicks: MINUTE, Overview: "A slow evening on the canal.", Genres: ["Family", "Animation"] },
  { Id: "spiral", Name: "Journey Into the Spiral", ProductionYear: 2026, RunTimeTicks: 95 * MINUTE, Overview: "Colours that turn.", Genres: ["Science Fiction"] },
  { Id: "alien1", Name: "Night Garden", ProductionYear: 1999, RunTimeTicks: 100 * MINUTE },
  { Id: "alien2", Name: "Night Garden", ProductionYear: 2014, RunTimeTicks: 100 * MINUTE },
  { Id: "baker", Name: "The Baker Street", Type: "Series" },
];
const screen = (Id: string, DeviceName: string, more: object = {}) => ({ Id, DeviceName, Client: "Jellyfin Web", PlayableMediaTypes: ["Audio", "Video"], SupportsRemoteControl: true, PlayState: { IsPaused: false }, ...more });

let app: Awaited<ReturnType<typeof pretendJellyfin>>;
beforeEach(async () => {
  closeDb();
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-secret");
  app = await pretendJellyfin({ films: FILMS as never });
  router.port = Number(new URL(app.at).port);
  app.state.owned = true;
  app.state.users.push(
    { Id: "o", Name: "owner", password: "owner-pass", Policy: { IsAdministrator: true }, seen: [] },
    { Id: "f", Name: "Family", password: "x", Policy: {}, seen: ["boat"] }, { Id: "me", Name: "switchyard", password: "x", Policy: {}, seen: [] },
  );
  app.state.keys.set("my-key", { user: "me", device: "switchyard-assistant" });
  app.state.keys.set("family-key", { user: "f", device: "switchyard-family" });
  changePart("films", { where: "here", state: "ready", ids: { me: "me" }, composeId: "c1", appName: "films-x1", domain: { host: "films.localhost", https: false, certificateType: "none" }, folders: [], screens: null });
  keepSecret("films", "key", "my-key");
  keepSecret("films", "familyKey", "family-key");
  keepSecret("films", "owner", "owner-pass");
});
afterEach(() => app.stop());
const call = (name: string, input: object = {}) => callTool(name, input, { actor: friday, waitMs: 5 });

describe("finding a film", () => {
  it("lists them, and finds one that is written wrong", async () => {
    const { text } = await call("films_find");
    expect(text).toContain("The Paper Boat (2026), 1 min, Family and Animation: A slow evening on the canal.");
    expect(text).toContain("The Baker Street, series");
    const one = (await call("films_find", { search: "papr boat" })).text;
    expect(one).toContain("The Paper Boat");
    expect(one).not.toContain("Spiral");
    expect((await call("films_find", { search: "the spiral film" })).text).toContain("Journey Into the Spiral");
    expect((await call("films_find", { search: "canal" })).text).toContain("The Paper Boat");
  });

  it("knows the genres, what nobody has seen, and says what there is when nothing fits", async () => {
    expect((await call("films_find", { genre: "science" })).text).not.toContain("Boat");
    expect((await call("films_find", { unseen: true })).text).not.toContain("Boat");
    expect((await call("films_find", { genre: "western" })).text).toMatch(/No film here is of the genre western\.[\s\S]*There is: The Paper Boat \(2026\).*Genres: Animation, Family, Science Fiction\./);
    keepSecret("films", "familyKey", null);
    expect((await call("films_find", { unseen: true })).text).toContain("Nobody knows here which films were seen");
    app.state.films = [];
    expect((await call("films_find")).text).toContain("There are no films yet. The owner adds them under Kits");
  });
});

describe("playing", () => {
  it("starts it on the only screen, and tells what the screen shows then", async () => {
    app.state.screens = [screen("tv", "Living room TV"), screen("phone", "Radio", { PlayableMediaTypes: ["Audio"] }), screen("old", "Printer", { SupportsRemoteControl: false })];
    const { ok, text } = await call("films_play", { action: "play", film: "paper boat" });
    expect(ok).toBe(true);
    expect(text).toMatch(/^DONE\.[\s\S]*Living room TV: The Paper Boat, 0 min in/);
    expect(app.state.commands).toEqual(["play boat"]);
    expect((await call("films_play", { action: "pause" })).text).toContain("paused");
    expect((await call("films_screens")).text).toContain("Living room TV (Jellyfin Web): The Paper Boat, 0 min in, paused");
    expect((await call("films_play", { action: "resume" })).text).not.toContain("paused");
    expect((await call("films_play", { action: "stop" })).text).toContain("Living room TV: nothing is playing");
    expect((await call("films_play", { action: "stop" })).text).toContain("Nothing is playing on any screen.");
  });

  it("goes on with a series where the family stopped", async () => {
    app.state.screens = [screen("tv", "Living room TV")];
    await call("films_play", { action: "play", film: "baker street" });
    expect(app.state.commands).toEqual(["play baker-e2"]);
  });

  it("asks back instead of guessing", async () => {
    app.state.screens = [screen("tv", "Living room TV"), screen("tab", "Kitchen tablet")];
    expect((await call("films_play", { action: "play", film: "night garden", screen: "tv" })).text).toContain('Several fit "night garden": Night Garden (1999) or Night Garden (2014). Ask which one they mean.');
    expect((await call("films_play", { action: "play", film: "paper boat" })).text).toContain("Which screen do they mean: Living room TV (Jellyfin Web) or Kitchen tablet (Jellyfin Web)? Ask.");
    expect((await call("films_play", { action: "play", film: "zebra crossing", screen: "tv" })).text).toContain('No film here is called "zebra crossing"');
    expect((await call("films_play", { action: "play" })).text).toContain("Say which film");
    expect((await call("films_play", { action: "play", film: "paper boat", screen: "the kitchen tablet" })).text).toContain("DONE");
    app.state.screens = [];
    expect((await call("films_play", { action: "play", film: "paper boat" })).text).toContain("No screen is ready.");
    expect(app.state.commands).toEqual(["play boat"]);
  });

  it("doesn't believe a screen that only says yes", async () => {
    app.state.screens = [screen("tv", "Living room TV")];
    app.state.stubborn = true;
    const { ok, text } = await call("films_play", { action: "play", film: "paper boat" });
    expect(ok).toBe(false);
    expect(text).toMatch(/^NOT DONE\. Living room TV took the order but doesn't show it/);
  });
});

describe("letting a television in", () => {
  it("always asks, and signs the owner out again", async () => {
    changeSettings("assistant", { care: "final" });
    app.state.quick.set("330766", null);
    const answer = callTool("films_let_in", { code: "330 766" }, { actor: friday, waitMs: 5_000 });
    await vi.waitFor(() => expect(listApprovals("waiting")).toHaveLength(1));
    const [{ id, plan }] = listApprovals("waiting");
    expect(plan).toMatchObject({ title: "Let the screen with the code 330 766 watch your films", final: true });
    expect(app.state.quick.get("330766")).toBeNull();
    answerApproval(id, "approved", "Sam");
    expect((await answer).text).toBe("DONE. The screen is in. It shows the films in a moment.");
    expect(app.state.quick.get("330766")).toBe("f");
    expect([...app.state.keys.values()].map(({ user }) => user)).toEqual(["me", "f"]);
  });

  it("refuses what isn't a code, and one that no screen shows", async () => {
    const { letIn } = await import("./films");
    await expect(letIn("12345")).rejects.toThrow("The code has six digits");
    await expect(letIn("111111")).rejects.toThrow("No screen shows this code anymore");
    keepSecret("films", "owner", "changed");
    await expect(letIn("111111")).rejects.toThrow("password of your account in Jellyfin was changed there");
  });

  it("isn't offered for a Jellyfin that is the owner's own", async () => {
    const names = async () => (await offeredTools({ actor: friday, access: "work" })).map(({ name }) => name).filter((name) => name.startsWith("films_"));
    expect(await names()).toEqual(["films_find", "films_screens", "films_play", "films_let_in"]);
    changePart("films", null);
    changePart("films", { where: "elsewhere", state: "ready", ids: { me: "me" }, address: app.at, call: app.at, name: "Attic" });
    expect(await names()).toEqual(["films_find", "films_screens", "films_play"]);
    expect((await call("films_find")).text).toContain("The Paper Boat");
  });

  it("can be told to look for new films", async () => {
    await lookForFilms();
    expect(app.state.refreshed).toBe(1);
  });
});
