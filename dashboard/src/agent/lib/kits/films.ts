/** What the assistant can do with the owner's films in Jellyfin: find, play, and let a television in. */
import "server-only";
import { setTimeout as pause } from "node:timers/promises";
import { Refusal } from "../core/route";
import { quoted } from "../gateway/redact";
import { tool } from "../gateway/registry";
import type { Tool } from "../gateway/types";
import { meantBy, oneOf } from "./names";
import { call, refused, through, type Json } from "./reach";
import { partState, readSecret } from "./state";

const APP = "Jellyfin";
/** A minute, in its own way of counting. */
const MINUTE = 600_000_000;

/** Every call says who asks. One device for each user: signing in on a device signs everybody else out there. */
const as = (who: "owner" | "assistant" | "family", key?: string) => ({ Authorization: `MediaBrowser Client="Switchyard", Device="Switchyard ${who}", DeviceId="switchyard-${who}", Version="1"${key ? `, Token="${key}"` : ""}` });

type Signed = (method: string, path: string, json?: object) => Promise<{ status: number; data: Json }>;

/** As the assistant's own user, who may see and play. As Family for what has been seen. */
async function ask<T>(method: string, path: string, { signal, who = "assistant" }: { signal: AbortSignal; who?: "assistant" | "family" }): Promise<T> {
  const { status, data } = await through("films", async ({ spot, key }) => {
    const answer = await call(spot, method, path, { headers: as(who, who === "family" ? readSecret("films", "familyKey")! : key), signal });
    if (answer.status === 401) throw refused(APP);
    return answer;
  });
  if (status >= 200 && status < 300) return data as T;
  console.warn(`[kits] ${APP}, ${path.split("?")[0]}:`, status);
  throw new Refusal(`${APP} could not do that.`);
}

/** For the few things that only the owner's account can do. Signs in for it, and out again. */
async function asOwner<T>(work: (ask: Signed) => Promise<T>): Promise<T> {
  const password = readSecret("films", "owner");
  if (partState("films")?.where !== "here" || !password) throw new Refusal("That only works with the films that Switchyard set up.");
  return through("films", async ({ spot }) => {
    const { status, data } = await call(spot, "POST", "/Users/AuthenticateByName", { headers: as("owner"), json: { Username: "owner", Pw: password } });
    if (status !== 200) throw new Refusal(`The password of your account in ${APP} was changed there, so Switchyard can't do that anymore. You can do it in ${APP} itself.`);
    const headers = as("owner", data.AccessToken);
    try {
      return await work((method, path, json) => call(spot, method, path, { headers, json }));
    } finally {
      await call(spot, "POST", "/Sessions/Logout", { headers }).catch(() => {});
    }
  });
}

/** Looks for new films now. By itself it takes up to some minutes. */
export const lookForFilms = () => asOwner(async (own) => {
  const { status } = await own("POST", "/Library/Refresh");
  if (status >= 300) throw new Refusal(`${APP} could not look for new films. It will find them by itself in a while.`);
});

/** A screen shows six digits, and with the owner's yes it is in as Family, without anybody typing a password. */
export async function letIn(words: string): Promise<void> {
  const code = codeOf(words);
  await asOwner(async (own) => {
    const family = ((await own("GET", "/Users")).data as Json[]).find(({ Name }) => Name === "Family");
    if (!family) throw new Refusal(`The account “Family” isn't in ${APP} anymore. Sign in on the screen with your own account instead.`);
    const { status } = await own("POST", `/QuickConnect/Authorize?${new URLSearchParams({ code, userId: family.Id })}`);
    if (status !== 200) throw new Refusal("No screen shows this code anymore. Type the one that it shows now.");
  });
}

function codeOf(words: string): string {
  const code = words.replace(/[\s-]/g, "");
  if (!/^\d{6}$/.test(code)) throw new Refusal("The code has six digits. The screen shows it when you choose Quick Connect there.");
  return code;
}

// ---- finding -----------------------------------------------------------------------------------------------------

interface Film { Id: string; Name: string; Type: "Movie" | "Series"; ProductionYear?: number; RunTimeTicks?: number; Overview?: string; Genres?: string[]; UserData?: { Played?: boolean } }

const films = async (options: { signal: AbortSignal; who?: "assistant" | "family" }) =>
  (await ask<{ Items: Film[] }>("GET", "/Items?recursive=true&includeItemTypes=Movie,Series&fields=Overview,Genres&enableImages=false&sortBy=SortName", options)).Items;

export const countFilms = async (signal: AbortSignal): Promise<number> => (await films({ signal })).length;

/** Makes the assistant's key worthless. */
export const giveFilmsKeyBack = () => ask("POST", "/Sessions/Logout", { signal: AbortSignal.timeout(10_000) });

const titled = ({ Name, ProductionYear }: Film) => (ProductionYear && !Name.includes(String(ProductionYear)) ? `${Name} (${ProductionYear})` : Name);
const FILLERS = ["film", "films", "movie", "movies", "series", "show"];
const meantFilms = (wish: string, all: Film[]) => meantBy(wish, all, ({ Name }) => Name, FILLERS);
const MOST_LINES = 40;

const filmsFind = tool<{ search?: string; genre?: string; unseen?: boolean }>({
  name: "films_find", title: "Look at the films", risk: "look",
  description: "Finds films and series in the owner's own collection, even with spelling mistakes, or lists what there is. It can't get new ones.",
  input: {
    type: "object",
    properties: { search: { type: "string", description: "The title, or a word from what it is about", maxLength: 200 }, genre: { type: "string", description: "Such as Comedy", maxLength: 60 }, unseen: { type: "boolean", description: "true: only what nobody has seen yet" } },
  },
  doing: ({ search }) => (search ? `Looking for the film “${search}”` : "Looking at the films"),
  async run({ search, genre, unseen }, { signal }) {
    if (unseen && !readSecret("films", "familyKey")) throw new Refusal("Nobody knows here which films were seen: that stands in the account of whoever watched. Ask without unseen.");
    const all = await films({ signal, who: unseen ? "family" : "assistant" });
    if (!all.length) return { ok: true, summary: "Looked at the films: there are none yet", text: "There are no films yet. The owner adds them under Kits: a folder of this computer, or films to upload. New ones appear after a minute or two." };
    const genres = [...new Set(all.flatMap(({ Genres = [] }) => Genres))].sort();
    let found = all.filter(({ UserData, Genres = [] }) => !(unseen && UserData?.Played) && (!genre || Genres.some((one) => one.toLowerCase().includes(genre.trim().toLowerCase()))));
    if (search?.trim()) {
      const word = search.trim().toLowerCase();
      const byTitle = meantFilms(search, found);
      found = byTitle.length ? byTitle : found.filter(({ Overview = "" }) => Overview.toLowerCase().includes(word));
    }
    if (!found.length) {
      const what = [search && `called "${search}"`, genre && `of the genre ${genre}`, unseen && "that nobody has seen"].filter(Boolean).join(" and ");
      return { ok: true, summary: "Looked at the films: nothing fits", text: `No film here is ${what}.\n${quoted("the owner's films", `There is: ${all.slice(0, MOST_LINES).map(titled).join(", ")}${all.length > MOST_LINES ? ` and ${all.length - MOST_LINES} more` : ""}.${genre && genres.length ? ` Genres: ${genres.join(", ")}.` : ""}`)}` };
    }
    // One or two were asked for: then the whole story. Of many, only the beginning.
    const length = found.length > 5 ? 90 : 400;
    const lines = found.slice(0, MOST_LINES).map((film) => {
      const story = film.Overview?.replace(/\s+/g, " ").trim() ?? "";
      return `${[titled(film), film.Type === "Series" ? "series" : film.RunTimeTicks ? `${Math.max(1, Math.round(film.RunTimeTicks / MINUTE))} min` : "", film.Genres?.join(" and ")].filter(Boolean).join(", ")}${story ? `: ${story.length > length ? `${story.slice(0, length)}…` : story}` : ""}`;
    });
    return {
      ok: true, summary: `Looked at the films: ${found.length} ${found.length === 1 ? "fits" : "fit"}`,
      text: `${quoted("the owner's films", lines.join("\n"))}${found.length > MOST_LINES ? `\nAnd ${found.length - MOST_LINES} more. Search for a title or a genre.` : ""}`,
    };
  },
});

// ---- screens and playing -----------------------------------------------------------------------------------------

interface Screen { Id: string; DeviceName: string; Client: string; PlayableMediaTypes?: string[]; SupportsRemoteControl?: boolean; NowPlayingItem?: { Id: string; Name: string; SeriesName?: string }; PlayState?: { IsPaused?: boolean; PositionTicks?: number } }

/** Those where the film app is open. A television that is off isn't among them. */
async function screens(signal: AbortSignal): Promise<Screen[]> {
  // A user without rights gets an empty list if it doesn't say whose screens it means.
  const { me } = partState("films")?.ids ?? {};
  const all = await ask<Screen[]>("GET", `/Sessions?activeWithinSeconds=960&controllableByUserId=${me}`, { signal });
  return all.filter((screen) => screen.SupportsRemoteControl && screen.PlayableMediaTypes?.includes("Video"));
}

const NO_SCREEN = "No screen is ready. The owner opens the Jellyfin app on the television or tablet, or the page of the films in a browser, and leaves it open.";
const nameOf = (screen: Screen) => screen.DeviceName;
function says({ NowPlayingItem: film, PlayState: state }: Screen): string {
  if (!film) return "nothing is playing";
  return `${film.SeriesName ? `${film.SeriesName}, ` : ""}${film.Name}, ${Math.floor((state?.PositionTicks ?? 0) / MINUTE)} min in${state?.IsPaused ? ", paused" : ""}`;
}

const filmsScreens = tool<Record<string, never>>({
  name: "films_screens", title: "Look at the screens", risk: "look", advanced: true,
  description: "Shows which televisions, tablets or browsers have the film app open, and what is playing there.",
  input: { type: "object", properties: {} }, doing: () => "Looking which screens are on",
  async run(_, { signal }) {
    const all = await screens(signal);
    return { ok: true, summary: `Looked at the screens: ${all.length || "none"} ready`, text: all.length ? quoted("the owner's screens", all.map((screen) => `${nameOf(screen)} (${screen.Client}): ${says(screen)}`).join("\n")) : NO_SCREEN };
  },
});

type PlayAction = "play" | "pause" | "resume" | "stop";
interface Playing { action: PlayAction; film?: string; screen?: string }

/** A film or an episode, ready to be started. */
interface Reel { id: string; name: string }

async function reelFor(wish: string | undefined, signal: AbortSignal): Promise<Reel> {
  if (!wish?.trim()) throw new Refusal("Say which film. films_find lists what there is.");
  const all = await films({ signal });
  const meant = meantFilms(wish, all);
  if (!meant.length) throw new Refusal(all.length ? `No film here is called "${wish.slice(0, 80)}". films_find lists what there is.` : "There are no films yet. The owner adds them under Kits.");
  if (meant.length > 1) throw new Refusal(`Several fit "${wish.slice(0, 80)}": ${oneOf(meant.slice(0, 6).map(titled))}. Ask which one they mean.`);
  const [film] = meant;
  if (film.Type !== "Series") return { id: film.Id, name: titled(film) };
  const family = readSecret("films", "familyKey") ? "family" : "assistant";
  const [next] = (await ask<{ Items: { Id: string; Name: string }[] }>("GET", `/Shows/NextUp?seriesId=${film.Id}&limit=1&enableImages=false`, { signal, who: family })).Items;
  const [first] = next ? [next] : (await ask<{ Items: { Id: string; Name: string }[] }>("GET", `/Shows/${film.Id}/Episodes?limit=1&enableImages=false`, { signal })).Items;
  if (!first) throw new Refusal(`${film.Name} has no episodes here.`);
  return { id: first.Id, name: `${film.Name}, ${first.Name}` };
}

function screenFor(all: Screen[], { action, screen: wish }: Playing): Screen {
  if (!all.length) throw new Refusal(NO_SCREEN);
  const busy = all.filter(({ NowPlayingItem: film }) => film);
  const fit = wish?.trim() ? meantBy(wish, all, nameOf, ["screen"]) : action === "play" ? all : busy;
  if (!fit.length) throw new Refusal(wish?.trim() ? `No screen called "${wish.slice(0, 60)}" is ready. There is: ${oneOf(all.map(nameOf))}.` : "Nothing is playing on any screen.");
  if (fit.length > 1) throw new Refusal(`Which screen do they mean: ${oneOf(fit.map((one) => `${nameOf(one)} (${one.Client})`))}? Ask.`);
  if (action !== "play" && !fit[0].NowPlayingItem) throw new Refusal(`Nothing is playing on ${nameOf(fit[0])}.`);
  return fit[0];
}

async function playing(input: Playing, signal: AbortSignal): Promise<{ screen: Screen; reel: Reel | null; title: string }> {
  const [all, reel] = await Promise.all([screens(signal), input.action === "play" ? reelFor(input.film, signal) : null]);
  const screen = screenFor(all, input);
  return { screen, reel, title: reel ? `Play ${reel.name} on ${nameOf(screen)}` : `${{ play: "Play", pause: "Pause", resume: "Go on with", stop: "Stop" }[input.action]} ${screen.NowPlayingItem!.Name} on ${nameOf(screen)}` };
}

const filmsPlay = tool<Playing>({
  name: "films_play", title: "Play a film", risk: "change",
  description: "Starts a film on a television, tablet or browser, or pauses, resumes or stops what is playing there.",
  input: {
    type: "object", required: ["action"],
    properties: {
      action: { type: "string", enum: ["play", "pause", "resume", "stop"], description: "What to do" }, film: { type: "string", description: "Its title. Only for play", maxLength: 200 },
      screen: { type: "string", description: "Such as Living room TV. Leave it out if only one is on", maxLength: 100 },
    },
  },
  doing: ({ action, film }) => (action === "play" ? `Starting ${film ?? "a film"}` : `${{ pause: "Pausing", resume: "Going on with", stop: "Stopping" }[action]} the film`),
  async plan(input, { signal }) {
    const { screen, reel, title } = await playing(input, signal);
    return { title, risk: "change", verb: title.split(" ")[0] === "Go" ? "Go on" : `${title.split(" ")[0]} it`, lines: [`Now: ${says(screen)}`], stamp: JSON.stringify([input.action, screen.Id, reel?.id]) };
  },
  async run(input, { signal }) {
    const { screen, reel, title } = await playing(input, signal);
    const path = reel ? `Playing?playCommand=PlayNow&itemIds=${reel.id}` : `Playing/${{ play: "Unpause", pause: "Pause", resume: "Unpause", stop: "Stop" }[input.action]}`;
    await ask("POST", `/Sessions/${screen.Id}/${path}`, { signal });
    const right = ({ NowPlayingItem: film, PlayState: state }: Screen) => (reel ? film?.Id === reel.id && (state?.PositionTicks ?? 0) > 0 : input.action === "stop" ? !film : Boolean(film) && Boolean(state?.IsPaused) === (input.action === "pause"));
    // The picture comes some seconds after the yes.
    for (let i = 0; i < 12; i += 1) {
      await pause(1_000, undefined, { signal });
      const now = (await screens(signal)).find(({ Id }) => Id === screen.Id);
      if (now && right(now)) return { ok: true, summary: title, text: `DONE. ${quoted("the owner's screen", `${nameOf(now)}: ${says(now)}`)}` };
    }
    return { ok: false, summary: `${title}: the screen didn't follow`, text: `NOT DONE. ${nameOf(screen)} took the order but doesn't show it after 12 seconds. Perhaps the app there is in the background, or it can't play this film. Ask the owner to look at the screen.` };
  },
});

const filmsLetIn = tool<{ code: string }>({
  name: "films_let_in", title: "Let a television in", risk: "danger", advanced: true,
  description: "Lets a television or tablet in that shows a six-digit Quick Connect code in the film app. Ask the owner to read the code to you.",
  input: { type: "object", required: ["code"], properties: { code: { type: "string", description: "The six digits", maxLength: 20 } } },
  doing: () => "Asking to let a screen in",
  async plan({ code }) {
    const digits = codeOf(code);
    return {
      title: `Let the screen with the code ${digits.slice(0, 3)} ${digits.slice(3)} watch your films`, verb: "Let it in", risk: "danger", final: true,
      why: "Only say yes if one of your own screens shows this code right now.", lines: ["It gets in as Family: it can play every film, and change nothing"], stamp: digits,
    };
  },
  async run({ code }) {
    await letIn(code);
    return { ok: true, summary: "Let a screen in to watch the films", text: "DONE. The screen is in. It shows the films in a moment." };
  },
});

/** Into a Jellyfin that is the owner's own already, only the owner lets somebody in. */
export const filmsTools = (): readonly Tool[] => [filmsFind, filmsScreens, filmsPlay, ...(partState("films")?.where === "here" ? [filmsLetIn] : [])];
