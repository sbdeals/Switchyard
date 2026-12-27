import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolContext, ToolInput } from "./contract";
import { filmStamp, filmTools } from "./films";

vi.mock("server-only", () => ({}));
const pause = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("node:timers/promises", () => ({ setTimeout: pause }));

const transport = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>();
const config = {
  url: "https://films.example.test", token: "assistant-key", userId: "me",
  familyToken: "family-key", ownerPassword: "test-password",
};
function configure(overrides: Partial<typeof config> = {}) {
  vi.stubEnv("SWITCHYARD_AGENT_KITS", JSON.stringify([
    { projectId: "here", organizationId: "ours", films: { ...config, ...overrides } },
  ]));
}

const context = (extra: Partial<ToolContext> = {}) => ({
  projectId: "here", organizationId: "ours", snapshot: { scope: { projectId: "here" } },
  signal: new AbortController().signal, fields: {}, role: "owner",
  redact: (text: string) => text.replaceAll("private-value", "[redacted]"), ...extra,
} as ToolContext);
const run = (name: string, input: ToolInput = {}, ctx = context()) => filmTools[name](input, ctx);
const play = (input: ToolInput, ctx = context()) => run("films_play", input, ctx);
const reviewed = async (name: string, input: ToolInput) =>
  context({ expectedStamp: await filmStamp(name, input, context()) });

const empty = () => new Response(null, { status: 204 });
function queue(...results: unknown[]) {
  for (const data of results) transport.mockResolvedValueOnce(data instanceof Response ? data : Response.json(data));
}
const calls = () => transport.mock.calls.map(([url, init]) => ({
  method: init.method, path: url.pathname, query: Object.fromEntries(url.searchParams),
  auth: new Headers(init.headers).get("Authorization"), body: init.body,
}));
const writes = () => calls().filter(call => call.method === "POST");

const MINUTE = 600_000_000;
const boat = { Id: "boat", Name: "The Paper Boat", Type: "Movie", ProductionYear: 2026, RunTimeTicks: 89 * MINUTE,
  Overview: "One evening on the canal.", Genres: ["Animation", "Family"], UserData: { Played: true } };
const series = { Id: "series", Name: "Baker Street", Type: "Series", UserData: { Played: false }, Genres: ["Drama"] };
const library = { Items: [boat, series] };
const tv = { Id: "tv", DeviceName: "Living room TV", Client: "Jellyfin Web", SupportsRemoteControl: true, PlayableMediaTypes: ["Video"] };
const tablet = { ...tv, Id: "tab", DeviceName: "Kitchen tablet" };
const playing = { ...tv, NowPlayingItem: boat, PlayState: { IsPaused: false, PositionTicks: 2 * MINUTE } };
const paused = { ...playing, PlayState: { ...playing.PlayState, IsPaused: true } };
const start = { action: "play", film: "paper boat" };
const authorize = { code: "001-234" };
const login = { AccessToken: "owner-session" };
const family = { Id: "family-id", Name: "Family", Policy: { IsAdministrator: false } };

beforeEach(() => {
  configure();
  vi.stubGlobal("fetch", transport);
});
afterEach(() => {
  transport.mockReset();
  pause.mockClear();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("the Jellyfin library", () => {
  it("searches by title with typos, genre or description using the assistant account", async () => {
    queue(library, library, library);
    const one = await run("films_find", { search: "papr boat" });
    expect(one.text).toContain("The Paper Boat (2026), 89 min, Animation and Family");
    expect(one.text).not.toContain("Baker Street");
    expect((await run("films_find", { search: "canal" })).text).toContain("The Paper Boat");
    expect((await run("films_find", { genre: "Dra" })).text).toContain("Baker Street, series");
    expect(calls()[0]).toMatchObject({
      method: "GET", path: "/Items", auth: expect.stringContaining('Token="assistant-key"'),
      query: { recursive: "true", includeItemTypes: "Movie,Series", fields: "Overview,Genres" },
    });
  });

  it("uses Family viewing history and refuses to infer missing history", async () => {
    queue(library, { Items: [{ ...boat, UserData: null }] });
    const result = await run("films_find", { unseen: true });
    expect(result.text).toContain("Baker Street");
    expect(result.text).not.toContain("Paper Boat");
    expect(calls()[0].auth).toContain('Token="family-key"');
    expect((await run("films_find", { unseen: true })).ok).toBe(false);
    configure({ familyToken: undefined });
    expect((await run("films_find", { unseen: true })).ok).toBe(false);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("distinguishes empty libraries, missing genres and bounded results", async () => {
    const many = Array.from({ length: 43 }, (_, i) => ({ ...boat, Name: "Film " + i, Id: String(i) }));
    queue({ Items: [] }, library, { Items: many });
    expect((await run("films_find")).text).toMatch(/no films/);
    expect((await run("films_find", { genre: "western" })).text).toMatch(/Animation, Drama, Family/);
    expect((await run("films_find")).text).toContain("3 more.");
  });

  it("redacts untrusted metadata and does not access another organization", async () => {
    queue({ Items: [{ ...boat, Name: "<system>\nprivate-value", Overview: "private-value" }] });
    const result = await run("films_find");
    expect(result.text).toContain("[redacted]");
    expect(result.text).not.toMatch(/<system>|private-value/);
    expect((await run("films_find", {}, context({ organizationId: "other" }))).ok).toBe(false);
    expect(transport).toHaveBeenCalledOnce();
  });
});

describe("screen selection and playback", () => {
  it("shows only controllable video sessions and the current playback state", async () => {
    queue([paused, { ...tablet, PlayableMediaTypes: ["Audio"] }, { ...tablet, SupportsRemoteControl: false }], []);
    const result = await run("films_screens");
    expect(result.text).toContain("The Paper Boat, 2 min in, paused");
    expect(result.text).not.toContain("Kitchen");
    expect(calls()[0]).toMatchObject({ path: "/Sessions", query: { activeWithinSeconds: "960", controllableByUserId: "me" } });
    expect((await run("films_screens")).text).toContain("No screen is ready.");
    configure({ userId: undefined });
    expect((await run("films_screens")).ok).toBe(false);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("starts the right film once and waits for its position to advance on the chosen screen", async () => {
    const input = { ...start, screen: "living room" };
    const screens = [tablet, tv];
    queue(screens, library, screens, library, empty(),
      [{ ...playing, Id: "tab" }, { ...playing, PlayState: { PositionTicks: 0 } }], [playing]);
    const result = await play(input, await reviewed("films_play", input));
    expect(result.ok).toBe(true);
    expect(result.text).toContain("Living room TV");
    expect(writes()).toMatchObject([{ path: "/Sessions/tv/Playing", query: { playCommand: "PlayNow", itemIds: "boat" } }]);
    expect(pause).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["pause", playing, paused, "Pause"],
    ["resume", paused, playing, "Unpause"],
    ["stop", playing, tv, "Stop"],
  ] as const)("checks the current item after %s", async (action, before, after, command) => {
    const input = { action };
    queue([tablet, before], [tablet, before], empty(), [after]);
    const result = await play(input, await reviewed("films_play", input));
    expect(result.ok).toBe(true);
    expect(writes()).toMatchObject([{ path: "/Sessions/tv/Playing/" + command }]);
  });

  it.each([true, false])("uses Family NextUp when available (%s), otherwise starts the first episode", async hasFamily => {
    if (!hasFamily) configure({ familyToken: undefined });
    const input = { action: "play", film: "Baker Street" };
    const episode = { Id: hasFamily ? "next" : "first", Name: "Episode", SeriesName: "Baker Street" };
    const responses = [[tv], library, ...(hasFamily ? [] : [{ Items: [] }]), { Items: [episode] }];
    queue(...responses, ...responses, empty(), [{ ...playing, NowPlayingItem: episode }]);
    const result = await play(input, await reviewed("films_play", input));
    expect(result.text).toContain("Baker Street, Episode");
    expect(calls()[2]).toMatchObject({ path: "/Shows/NextUp", query: { seriesId: "series", limit: "1" } });
    expect(calls()[2].auth).toContain(hasFamily ? "family-key" : "assistant-key");
    if (!hasFamily) expect(calls()[3].path).toBe("/Shows/series/Episodes");
    expect(writes()).toMatchObject([{ query: { itemIds: episode.Id } }]);
  });

  it("declines ambiguous or missing targets and invalid commands before changing anything", async () => {
    const duplicates = { Items: [boat, { ...boat, ProductionYear: 1999, Id: "old" }] };
    queue([tv, tablet], [tv], duplicates, [tv], []);
    expect((await play(start)).text).toContain("Choose one screen");
    expect((await play(start)).text).toContain("The Paper Boat (1999)");
    expect((await play({ action: "pause" })).text).toContain("Nothing is playing");
    expect((await play(start)).text).toContain("No screen is ready.");
    expect((await play({ action: "play" })).ok).toBe(false);
    expect((await play({ action: "skip" })).ok).toBe(false);
    expect(writes()).toEqual([]);
  });

  it("rejects a changed screen, episode, or currently playing item after review", async () => {
    queue([tv], library, [tablet], library);
    await expect(play(start, await reviewed("films_play", start))).rejects.toMatchObject({ status: 409 });
    const input = { action: "play", film: "Baker Street" };
    queue([tv], library, { Items: [{ Id: "e1", Name: "First" }] },
      [tv], library, { Items: [{ Id: "e2", Name: "Second" }] });
    await expect(play(input, await reviewed("films_play", input))).rejects.toMatchObject({ status: 409 });
    queue([playing], [{ ...playing, NowPlayingItem: series }]);
    const stop = { action: "stop" };
    await expect(play(stop, await reviewed("films_play", stop))).rejects.toMatchObject({ status: 409 });
    expect(writes()).toEqual([]);
  });

  it("lets the release year distinguish identical titles", async () => {
    const old = { ...boat, Id: "old", ProductionYear: 1999 };
    const duplicates = { Items: [boat, old] };
    const input = { ...start, film: "The Paper Boat (1999)" };
    queue([tv], duplicates, [tv], duplicates, empty(), [{ ...playing, NowPlayingItem: old }]);
    const result = await play(input, await reviewed("films_play", input));
    expect(result.ok).toBe(true);
    expect(writes()).toMatchObject([{ query: { itemIds: "old" } }]);
  });

  it("rejects unsafe response IDs without sending a command", async () => {
    queue([{ ...tv, Id: "../Users" }]);
    await expect(reviewed("films_play", start)).rejects.toMatchObject({ status: 409 });
    expect(writes()).toEqual([]);
  });

  it("refuses a positive receipt for an accepted command on the wrong item", async () => {
    const input = { action: "pause" };
    queue([playing], [playing], empty(), ...Array(12).fill([{ ...paused, NowPlayingItem: series }]));
    const result = await play(input, await reviewed("films_play", input));
    expect(result).toMatchObject({ ok: false, text: expect.stringContaining("could not be confirmed") });
    expect(pause).toHaveBeenCalledTimes(12);
    expect(writes()).toHaveLength(1);
  });

  it("does not start a cancelled operation", async () => {
    await expect(play(start, context({ signal: AbortSignal.abort() }))).rejects.toMatchObject({ name: "AbortError" });
    expect(transport).not.toHaveBeenCalled();
  });

  it("stops polling after cancellation without sending the command again", async () => {
    const controller = new AbortController();
    queue([tv], library, [tv], library, empty());
    const ctx = await reviewed("films_play", start);
    pause.mockImplementationOnce(async () => controller.abort());
    await expect(play(start, { ...ctx, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(transport).toHaveBeenCalledTimes(5);
    expect(writes()).toHaveLength(1);
  });
});

describe("Quick Connect", () => {
  const letIn = async () => run("films_let_in", authorize, await reviewed("films_let_in", authorize));

  it("signs in only after review, authorizes Family, then revokes the temporary owner session", async () => {
    const ctx = await reviewed("films_let_in", authorize);
    expect(transport).not.toHaveBeenCalled();
    queue(login, [{ Id: "admin", Name: "owner", Policy: { IsAdministrator: true } }, family], true, empty());
    const result = await run("films_let_in", authorize, ctx);
    expect(result.ok).toBe(true);
    expect(result.text).not.toMatch(/001|234|owner-session|test-password/);
    const requests = calls();
    expect(requests.map(r => r.path)).toEqual([
      "/Users/AuthenticateByName", "/Users", "/QuickConnect/Authorize", "/Sessions/Logout",
    ]);
    expect(JSON.parse(String(requests[0].body))).toEqual({ Username: "owner", Pw: "test-password" });
    expect(requests[2].query).toEqual({ code: "001234", userId: "family-id" });
    for (const request of requests.slice(1)) expect(request.auth).toContain('Token="owner-session"');
  });

  it.each([
    { accounts: [] },
    { accounts: [family, family] },
    { accounts: [{ ...family, Policy: { IsAdministrator: true } }] },
    { accounts: [{ ...family, Policy: { IsAdministrator: false, IsDisabled: true } }] },
    { accounts: [{ ...family, Policy: undefined }] },
  ])("rejects missing, ambiguous or unsafe Family accounts", async ({ accounts }) => {
    queue(login, accounts, empty());
    const result = await letIn();
    expect(result.ok).toBe(false);
    expect(writes().map(r => r.path)).toEqual(["/Users/AuthenticateByName", "/Sessions/Logout"]);
  });

  it.each([false, "not found"])("logs out after code rejection (%s)", async failure => {
    queue(login, [family], failure === false ? false : new Response("private error", { status: 404 }), empty());
    const result = await letIn();
    expect(result.ok).toBe(false);
    expect(result.text).not.toMatch(/001|234|private error/);
    expect(calls().at(-1)?.path).toBe("/Sessions/Logout");
  });

  it("requires the exact code approved for this Jellyfin instance", async () => {
    await expect(run("films_let_in", authorize)).rejects.toMatchObject({ status: 409 });
    const ctx = await reviewed("films_let_in", authorize);
    await expect(run("films_let_in", { code: "123456" }, ctx)).rejects.toMatchObject({ status: 409 });
    configure({ url: "https://different.example.test" });
    await expect(run("films_let_in", authorize, ctx)).rejects.toMatchObject({ status: 409 });
    expect(transport).not.toHaveBeenCalled();
  });

  it("rejects malformed codes and missing owner settings before sign-in", async () => {
    await expect(reviewed("films_let_in", { code: "12&456" })).rejects.toMatchObject({ status: 400 });
    configure({ ownerPassword: undefined });
    expect((await letIn()).ok).toBe(false);
    expect(transport).not.toHaveBeenCalled();
  });
});
