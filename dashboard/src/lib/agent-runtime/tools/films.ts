import "server-only";
import { createHmac } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { z } from "zod";
import { AgentError, conflict } from "../errors";
import type { ToolContext, ToolHandler, ToolHandlers, ToolInput, ToolResult } from "./contract";
import { kitClient, KitError, type KitClient } from "./kit-client";
import { meantBy, oneOf, sameName } from "./names";

const MINUTE = 600_000_000; // Jellyfin uses 100 ns ticks.
const MAX_ROWS = 40;
const NO_SCREEN = "No screen is ready. Open Jellyfin on the television, tablet or browser and leave it open.";
const id = z.string().regex(/^[a-zA-Z0-9_-]+$/);
const item = z.object({ Id: id, Name: z.string().min(1) });
const library = z.object({ Items: z.array(item.extend({
  Type: z.enum(["Movie", "Series"]),
  ProductionYear: z.number().nullish(), RunTimeTicks: z.number().nullish(),
  Overview: z.string().nullish(), Genres: z.array(z.string()).nullish(),
  UserData: z.object({ Played: z.boolean().nullish() }).nullish(),
})) });
type Film = z.infer<typeof library>["Items"][number];
const episodes = z.object({ Items: z.array(item) });
const sessions = z.array(z.object({
  Id: id, DeviceName: z.string(), Client: z.string(),
  SupportsRemoteControl: z.boolean().nullish(), PlayableMediaTypes: z.array(z.string()).nullish(),
  NowPlayingItem: item.extend({ SeriesName: z.string().nullish() }).nullish(),
  PlayState: z.object({ IsPaused: z.boolean().nullish(), PositionTicks: z.number().nullish() }).nullish(),
}));
type Screen = z.infer<typeof sessions>[number];
const users = z.array(item.extend({
  Policy: z.object({ IsAdministrator: z.boolean().optional(), IsDisabled: z.boolean().optional() }).nullish(),
}));

class FilmError extends Error {
  // Only the fixed prompt may cross the approval API boundary.
  constructor(readonly prompt: string, choices?: string) {
    super(choices ? `${prompt} ${choices}` : prompt);
  }
}

function handler(run: (input: ToolInput, client: KitClient, ctx: ToolContext) => Promise<ToolResult>): ToolHandler {
  return async (input, ctx) => {
    ctx.signal.throwIfAborted();
    try {
      const result = await run(input, kitClient(ctx, "films"), ctx);
      ctx.signal.throwIfAborted();
      return { ...result, text: ctx.redact(result.text) };
    } catch (error) {
      ctx.signal.throwIfAborted();
      if (error instanceof FilmError || error instanceof KitError) return { ok: false, text: ctx.redact(error.message) };
      if (error instanceof z.ZodError) return { ok: false, text: "Jellyfin returned an unexpected response." };
      throw error;
    }
  };
}

// Treat descriptions, titles and device names as data from an external service.
function metadata(text: string) {
  return text.replace(/[<>\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim();
}

function title({ Name, ProductionYear }: Film) {
  return ProductionYear && !Name.includes(String(ProductionYear)) ? `${Name} (${ProductionYear})` : Name;
}

function byTitle(search: string, films: Film[]) {
  const exact = films.filter(film => sameName(film.Name, search) || sameName(title(film), search));
  return exact.length ? exact : meantBy(search, films, film => film.Name, ["film", "films", "movie", "movies", "series", "show"]);
}

async function films(client: KitClient, asFamily = false) {
  if (asFamily && !client.hasFamily) throw new FilmError("Configure a Family token to check viewing history, or search without unseen.");
  return library.parse(await client.request("GET", "/Items", {
    asFamily,
    query: {
      recursive: "true", includeItemTypes: "Movie,Series", fields: "Overview,Genres",
      enableImages: "false", enableUserData: "true", sortBy: "SortName",
    },
  })).Items;
}

const find = handler(async (input, client, ctx) => {
  const search = typeof input.search === "string" ? input.search.trim() : "";
  const genre = typeof input.genre === "string" ? input.genre.trim().toLowerCase() : "";
  const unseen = input.unseen === true;
  const all = await films(client, unseen);
  if (!all.length) return { ok: true, text: "The Jellyfin library has no films or series yet." };
  if (unseen && all.some(film => film.UserData?.Played == null)) {
    throw new FilmError("Jellyfin did not provide complete Family viewing history. Search without unseen.");
  }
  const available = unseen ? all.filter(film => film.UserData?.Played === false) : all;
  let found = available.filter(film => !genre || film.Genres?.some(g => g.toLowerCase().includes(genre)));
  if (search) {
    const titles = byTitle(search, found);
    found = titles.length ? titles : found.filter(film => film.Overview?.toLowerCase().includes(search.toLowerCase()));
  }
  if (!found.length) {
    const genres = [...new Set(available.flatMap(film => film.Genres ?? []))].sort();
    const sample = available.slice(0, MAX_ROWS).map(title).join(", ");
    return { ok: true, text: [
      "No films or series match these filters.",
      sample && `Available titles include ${metadata(sample)}.`,
      genre && genres.length && `Available genres include ${metadata(genres.slice(0, MAX_ROWS).join(", "))}.`,
    ].filter(Boolean).join("\n") };
  }
  const limit = found.length > 5 ? 90 : 400;
  const lines = found.slice(0, MAX_ROWS).map(film => {
    const runtime = film.RunTimeTicks ? `${Math.max(1, Math.round(film.RunTimeTicks / MINUTE))} min` : "";
    const info = [title(film), film.Type === "Series" ? "series" : runtime, film.Genres?.join(" and ")];
    const story = metadata(ctx.redact(film.Overview ?? ""));
    const excerpt = story.length > limit ? `${story.slice(0, limit)}…` : story;
    return [metadata(info.filter(Boolean).join(", ")), excerpt].filter(Boolean).join(" — ");
  });
  if (found.length > MAX_ROWS) lines.push(`${found.length - MAX_ROWS} more. Narrow the search by title or genre.`);
  return { ok: true, text: ["Jellyfin library data", ...lines].join("\n") };
});

async function screens(client: KitClient) {
  if (!client.userId) throw new FilmError("Set the Jellyfin assistant user ID to find controllable screens.");
  return sessions.parse(await client.request("GET", "/Sessions", {
    query: { activeWithinSeconds: "960", controllableByUserId: client.userId },
  })).filter(screen => screen.SupportsRemoteControl && screen.PlayableMediaTypes?.includes("Video"));
}

function screenName(screen: Screen) {
  return metadata(`${screen.DeviceName} (${screen.Client})`);
}

function showing({ NowPlayingItem: film, PlayState: state }: Screen) {
  if (!film) return "nothing is playing";
  const elapsed = state?.PositionTicks == null ? "" : `${Math.floor(state.PositionTicks / MINUTE)} min in`;
  return metadata([film.SeriesName, film.Name, elapsed, state?.IsPaused && "paused"].filter(Boolean).join(", "));
}

function chooseScreen(all: Screen[], name: string, start: boolean) {
  if (!all.length) throw new FilmError(NO_SCREEN);
  const named = all.filter(screen => sameName(screenName(screen), name));
  const matches = name
    ? named.length ? named : meantBy(name, all, screen => screen.DeviceName, ["screen"])
    : all.filter(screen => start || screen.NowPlayingItem);
  if (!matches.length && !name) throw new FilmError("Nothing is playing on any screen.");
  if (matches.length !== 1) throw new FilmError("Choose one screen from films_screens.", oneOf((matches.length ? matches : all).map(screenName)));
  if (!start && !matches[0].NowPlayingItem) throw new FilmError("Nothing is playing on the chosen screen.");
  return matches[0];
}

async function resolveFilm(client: KitClient, search: string) {
  const matches = byTitle(search, await films(client));
  if (!matches.length) throw new FilmError("No title matches. Use films_find to list the collection.");
  if (matches.length > 1) throw new FilmError("Choose one title from films_find. Include the year.", metadata(oneOf(matches.slice(0, 6).map(title))));
  const [film] = matches;
  if (film.Type === "Movie") return film.Id;
  const query = { limit: "1", enableImages: "false" };
  const [next] = episodes.parse(await client.request("GET", "/Shows/NextUp", {
    asFamily: client.hasFamily, query: { ...query, seriesId: film.Id },
  })).Items;
  if (next) return next.Id;
  const [first] = episodes.parse(await client.request("GET", `/Shows/${film.Id}/Episodes`, { query })).Items;
  if (!first) throw new FilmError("This series has no available episodes.");
  return first.Id;
}

// Bind the review to the server configuration and resolved targets. In
// particular, a Quick Connect code must not be recoverable from a plain hash.
function fingerprint(client: KitClient, ...values: (string | undefined)[]) {
  return createHmac("sha256", client.stamp).update(JSON.stringify(values)).digest("hex");
}

async function playback({ action, film, screen }: ToolInput, client: KitClient) {
  if (action !== "play" && action !== "pause" && action !== "resume" && action !== "stop") {
    throw new FilmError("Choose play, pause, resume or stop.");
  }
  const title = typeof film === "string" ? film.trim() : "";
  if (action === "play" && !title) throw new FilmError("Choose a title with films_find before playing a film.");
  const target = chooseScreen(await screens(client), typeof screen === "string" ? screen.trim() : "", action === "play");
  const itemId = action === "play" ? await resolveFilm(client, title) : target.NowPlayingItem!.Id;
  const stamp = fingerprint(client, action, target.Id, target.DeviceName, itemId, target.NowPlayingItem?.Id);
  return { action, target, itemId, stamp } as const;
}

function codeOf(code: unknown) {
  const digits = typeof code === "string" ? code.replace(/[\s-]/g, "") : "";
  if (!/^\d{6}$/.test(digits)) throw new FilmError("Enter the six digits shown by Jellyfin Quick Connect.");
  return digits;
}

export async function filmStamp(name: string, input: ToolInput, ctx: ToolContext): Promise<string> {
  ctx.signal.throwIfAborted();
  const client = kitClient(ctx, "films");
  try {
    if (name === "films_let_in") return fingerprint(client, name, codeOf(input.code));
    if (name !== "films_play") throw new AgentError(400, "Unsupported playback action.");
    return (await playback(input, client)).stamp;
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (error instanceof FilmError) throw new AgentError(400, error.prompt);
    if (error instanceof z.ZodError) throw new AgentError(409, "Jellyfin returned an unexpected response.");
    throw error;
  }
}

const play = handler(async (input, client, ctx) => {
  const { action, target, itemId, stamp } = await playback(input, client);
  if (stamp !== ctx.expectedStamp) conflict();
  const path = `/Sessions/${target.Id}/Playing`;
  ctx.signal.throwIfAborted();
  if (action === "play") {
    await client.request("POST", path, { query: { playCommand: "PlayNow", itemIds: itemId } });
  } else {
    const command = { pause: "Pause", resume: "Unpause", stop: "Stop" }[action];
    await client.request("POST", `${path}/${command}`);
  }
  // A successful POST only means Jellyfin accepted the command.
  for (let i = 0; i < 12; i++) {
    await pause(1_000, undefined, { signal: ctx.signal });
    const now = (await screens(client)).find(screen => screen.Id === target.Id);
    if (!now) continue;
    const current = now.NowPlayingItem;
    const state = now.PlayState;
    const confirmed = action === "stop" ? !current : current?.Id === itemId && (
      action === "play" ? (state?.PositionTicks ?? 0) > 0 && state?.IsPaused !== true
        : state?.IsPaused === (action === "pause")
    );
    if (confirmed) return { ok: true, text: `${screenName(now)} shows ${showing(now)}.` };
  }
  return { ok: false, text: `Jellyfin accepted the command but playback on ${screenName(target)} could not be confirmed. Check the screen.` };
});

const letIn = handler(async ({ code }, client, ctx) => {
  const digits = codeOf(code);
  if (fingerprint(client, "films_let_in", digits) !== ctx.expectedStamp) conflict();
  return client.asOwner(async request => {
    const family = users.parse(await request("GET", "/Users")).filter(user => user.Name === "Family");
    if (family.length !== 1 || family[0].Policy?.IsAdministrator !== false || family[0].Policy.IsDisabled) {
      throw new FilmError("Quick Connect requires one enabled, non-administrator Jellyfin account named Family.");
    }
    ctx.signal.throwIfAborted();
    try {
      const allowed = await request("POST", "/QuickConnect/Authorize", { query: { code: digits, userId: family[0].Id } });
      if (allowed === true) return { ok: true, text: "Jellyfin authorized this screen to watch films as Family." };
    } catch (error) {
      if (!(error instanceof KitError) || error.httpStatus !== 404) throw error;
    }
    throw new FilmError("Jellyfin did not accept this Quick Connect code. Check the current code on the screen.");
  });
});

export const filmTools: ToolHandlers = {
  films_find: find,
  films_screens: handler(async (_, client) => {
    const all = await screens(client);
    const lines = all.map(screen => `${screenName(screen)} — ${showing(screen)}`);
    return { ok: true, text: lines.join("\n") || NO_SCREEN };
  }),
  films_play: play,
  films_let_in: letIn,
};
