/**
 * What the assistant can do in the house, through Home Assistant. Its key
 * could open every door there, so what asks first is decided here.
 */
import "server-only";
import { setTimeout as pause } from "node:timers/promises";
import { Refusal } from "../core/route";
import { quoted } from "../gateway/redact";
import { tool } from "../gateway/registry";
import type { Tool, ToolResult } from "../gateway/types";
import { meantBy, oneOf, sameName, wordsOf } from "./names";
import { call, Line, refused, through, type Json } from "./reach";

const APP = "Home Assistant";

interface State { entity_id: string; state: string; attributes: Json }
interface Device {
  id: string; name: string; room: string;
  /** Home Assistant's own word: light, switch, cover, … */
  kind: string;
  /** A door, a gate, a lock: never without the owner's OK. */
  door: boolean;
  now: State;
}

/** The words for people, and for the AI. */
const WORDS: Record<string, string> = { light: "lamp", switch: "plug", input_boolean: "switch", fan: "fan", climate: "heating", humidifier: "humidifier", cover: "blind", lock: "lock", media_player: "player", binary_sensor: "sensor" };
const wordOf = ({ kind, door }: Device) => (door && kind === "cover" ? "door" : WORDS[kind] ?? kind.replaceAll("_", " "));
/** What can be turned on and off. */
const SWITCHED = ["light", "switch", "input_boolean", "fan", "climate", "humidifier"];

const LOCKS = ["lock", "alarm_control_panel", "valve", "siren"];
/** Many garage doors hang on a plain relay, or don't say what they are. Then only the name tells. */
const DOOR_NAME = /(?<!out|in)doors?\b|\bgates?\b|garage|\block\b|tür(?!kis)|\btor\b|(garten|hof|einfahrts?|roll)tor|schloss|\bporte\b|portail|serrure|puerta|port[oó]n|cochera|cerradura|\bporta\b|port[aã]o|cancello|serratura|deur|poort/iu;
const LAMP_NAME = /light|lamp|licht|leuchte|lumi[eè]re|luz|luce/iu;
const isDoor = (kind: string, name: string, attributes: Json) => LOCKS.includes(kind)
  || (kind === "cover" && ["garage", "gate", "door"].includes(attributes.device_class))
  || (["cover", "switch", "input_boolean"].includes(kind) && DOOR_NAME.test(name) && !LAMP_NAME.test(name));

/** Everything that the owner opened to assistants, there under Settings, Voice assistants. */
async function opened(signal: AbortSignal): Promise<Device[]> {
  const [rooms, entries, things, states] = await through("lights", async ({ spot, key }) => {
    const line = await Line.open(spot, key, signal);
    try {
      return await Promise.all(["config/area_registry/list", "config/entity_registry/list", "config/device_registry/list", "get_states"].map((type) => line.ask(type)));
    } finally {
      line.close();
    }
  }) as Json[][];
  const roomNames = new Map(rooms.map((room) => [room.area_id, room.name as string]));
  const roomOfThing = new Map(things.map((thing) => [thing.id, thing.area_id]));
  const now = new Map((states as State[]).map((state) => [state.entity_id, state]));
  return entries.flatMap((entry): Device[] => {
    const state = now.get(entry.entity_id);
    if (!state || entry.options?.conversation?.should_expose !== true || entry.disabled_by || entry.hidden_by) return [];
    const kind = entry.entity_id.split(".")[0];
    // Home Assistant opens its shopping list to assistants as well.
    if (kind === "todo") return [];
    const name = String(state.attributes.friendly_name ?? entry.entity_id);
    return [{ id: entry.entity_id, name, kind, now: state, room: roomNames.get(entry.area_id ?? roomOfThing.get(entry.device_id)) ?? "", door: isDoor(kind, name, state.attributes) }];
  });
}

export const countDevices = async (signal: AbortSignal): Promise<number> => (await opened(signal)).length;

/** Makes the assistant's key worthless. */
export const giveHomeKeyBack = (): Promise<void> => through("lights", async ({ spot, key }) => {
  const line = await Line.open(spot, key);
  try {
    const own = (await line.ask("auth/refresh_tokens") as Json[]).find(({ is_current }) => is_current);
    // The line ends with its key, so there may be no answer.
    if (own) await line.ask("auth/delete_refresh_token", { refresh_token_id: own.id }).catch(() => {});
  } finally {
    line.close();
  }
});

async function devices(signal: AbortSignal): Promise<Device[]> {
  const all = await opened(signal);
  if (!all.length) throw new Refusal("No device is open to assistants yet. The owner adds devices in Home Assistant under Settings, Devices & services, and opens them to you there under Settings, Voice assistants, Expose.");
  return all.sort((a, b) => a.room.localeCompare(b.room) || a.name.localeCompare(b.name));
}

const SENSES: Record<string, [string, string]> = {
  motion: ["movement", "no movement"], occupancy: ["somebody is there", "nobody is there"], presence: ["somebody is there", "nobody is there"], door: ["open", "closed"], window: ["open", "closed"], garage_door: ["open", "closed"], opening: ["open", "closed"],
  moisture: ["WET", "dry"], smoke: ["SMOKE", "no smoke"], gas: ["GAS", "no gas"], carbon_monoxide: ["CARBON MONOXIDE", "no carbon monoxide"], battery: ["battery is low", "battery is fine"], problem: ["has a problem", "fine"],
};

/** What it is doing now. */
function says({ kind, now: { state, attributes: about } }: Device): string {
  if (state === "unavailable" || state === "unknown") return "doesn't answer";
  if (kind === "light") return state === "on" && about.brightness ? `on, ${Math.max(1, Math.round(about.brightness / 2.55))}%` : state;
  if (kind === "fan") return state === "on" && about.percentage ? `on, ${about.percentage}%` : state;
  if (kind === "cover") return state === "open" && typeof about.current_position === "number" ? `${about.current_position}% open` : state;
  if (kind === "climate") {
    const wanted = about.temperature ?? (about.target_temp_low != null ? `${about.target_temp_low} to ${about.target_temp_high}` : null);
    return [state === "off" ? "off" : `on (${state.replaceAll("_", " and ")})`, about.current_temperature != null ? `it is ${about.current_temperature} degrees` : "", wanted != null ? `set to ${wanted} degrees` : ""].filter(Boolean).join(", ");
  }
  if (kind === "binary_sensor") return SENSES[about.device_class]?.[state === "on" ? 0 : 1] ?? state;
  return `${state}${about.unit_of_measurement ? ` ${about.unit_of_measurement}` : ""}`;
}

const roomsOf = (all: readonly Device[]) => [...new Set(all.map(({ room }) => room))].filter(Boolean);
const EVERYWHERE = /^(everywhere|all( the)?( rooms)?|(the |my )?(whole |entire )?(house|home|flat|apartment|place))$/i;

/** The devices of a room. Without one, or with "everywhere", all of them. */
function inRoom(all: readonly Device[], room: string | undefined): readonly Device[] {
  const rooms = roomsOf(all);
  if (!room?.trim() || (EVERYWHERE.test(room.trim()) && !rooms.some((one) => sameName(one, room)))) return all;
  const meant = meantBy(room, rooms, (one) => one, ["room"]);
  if (!meant.length) throw new Refusal(`There is no room "${room.slice(0, 60)}". ${rooms.length ? `There is: ${rooms.join(", ")}.` : "No device has a room yet. The owner sets that in Home Assistant."}`);
  if (meant.length > 1) throw new Refusal(`Do they mean the room ${oneOf(meant)}? Ask.`);
  return all.filter((device) => device.room === meant[0]);
}

const placeOf = ({ name, room }: Device) => (room ? `${name} (${room})` : name);

/** Words that many devices share. They say what something is, and not which one. */
const KINDS = /^(lights?|lamps?|lighting|blinds?|curtains?|shades?|shutters?|heating|heaters?|thermostats?|radiators?|fans?|plugs?|sockets?|outlets?|switch(es)?|doors?|gates?|locks?)$/;
const SMALL_WORDS = /^(the|my|our|a|an|all|both|every|each|in|of|at|on|to|for|and|please|now|room)$/;

/** What a wish says beside the kind and the room: "coffee machine" of "the coffee machine plug in the kitchen". */
const beside = (wish: string, room: string): string => {
  const place = wordsOf(room);
  return wordsOf(wish).filter((word) => !KINDS.test(word) && !SMALL_WORDS.test(word) && !(room && meantBy(word, place, (one) => one).length)).join(" ");
};

function fitting(all: readonly Device[], wish: string): Device[] {
  const same = all.filter(({ name }) => sameName(name, wish));
  if (same.length) return same;
  // "The lamp in the bedroom" says the room as well. But a coffee machine isn't the fridge, although both hang on a plug in the kitchen.
  return meantBy(wish, all, ({ name, room }) => `${name} ${room}`).filter((device) => {
    const which = beside(wish, device.room);
    return !which || meantBy(which, [device], ({ name }) => wordsOf(name).filter((word) => !KINDS.test(word)).join(" ") || name).length > 0;
  });
}

/** What people say, and what it is called here. */
const CALLED: [word: string, said: RegExp][] = [
  ["lamp", /\b(lights?|lamps?|lighting)\b/i], ["blind", /\b(blinds?|curtains?|shades?|shutters?)\b/i], ["heating", /\b(heating|heaters?|thermostats?|radiators?)\b/i],
  ["fan", /\bfans?\b/i], ["plug", /\b(plugs?|sockets?|outlets?)\b/i],
];
const kindSaid = (wish: string): string | undefined => CALLED.find(([, words]) => words.test(wish))?.[0];

/** "The lights in the living room": what is of this kind there, whatever each is called. Empty: more is said than the kind and the room, or nobody can mean it like that. */
function ofItsKind(all: readonly Device[], wish: string, room?: string): Device[] {
  const word = kindSaid(wish);
  if (!word) return [];
  const place = room?.trim() || beside(wish, "");
  const [here, another] = place ? meantBy(place, roomsOf(all), (one) => one, ["room"]) : [];
  if (place && (!here || another || beside(wish, here))) return [];
  return all.filter((device) => wordOf(device) === word && (!place || device.room === here));
}

/** "The lights" of a room are all of them, "the bedside lamps" those with that name, and "the light" is one. Null: one device is meant. */
function severalAtOnce(all: readonly Device[], wish: string, room?: string): Device[] | null {
  if (!/\b(lights|lamps|lighting|blinds|curtains|shades|shutters|fans|plugs|sockets|outlets|heaters|radiators|thermostats)\b/i.test(wish)) return null;
  const named = fitting(inRoom(all, room), wish);
  if (named.length === 1 && sameName(named[0].name, wish)) return null;
  const kind = ofItsKind(all, wish, room);
  const these = (kind.length ? kind : named.filter((device) => wordOf(device) === kindSaid(wish))).filter(({ door }) => !door);
  return these.length > 1 && new Set(these.map((one) => one.room)).size === 1 ? these : null;
}

/** The one device that is meant. */
function theOne(all: readonly Device[], wish: string, room?: string): Device {
  const near = inRoom(all, room), named = fitting(near, wish);
  const kind = named.length === 1 && sameName(named[0].name, wish) ? [] : ofItsKind(all, wish, room);
  const meant = kind.length ? kind : named;
  if (meant.length === 1) return meant[0];
  if (meant.length > 1) throw new Refusal(`Several fit "${wish.slice(0, 60)}": ${oneOf(meant.slice(0, 6).map(placeOf))}. Ask which one they mean.`);
  throw new Refusal(`There is no "${wish.slice(0, 60)}"${room ? ` in ${near[0]?.room || "that room"}` : ""} among the devices that are open to you. There is: ${near.slice(0, 40).map(placeOf).join(", ")}.`);
}

const stateOf = (id: string, signal: AbortSignal) => ask<State>("GET", `/api/states/${id}`, signal);

async function ask<T>(method: string, path: string, signal: AbortSignal, json?: object): Promise<T> {
  const { status, data } = await through("lights", async ({ spot, key }) => {
    const answer = await call(spot, method, path, { headers: { Authorization: `Bearer ${key}` }, json, signal, seconds: 30 });
    if (answer.status === 401) throw refused(APP);
    return answer;
  });
  if (status >= 200 && status < 300) return data as T;
  console.warn(`[kits] ${APP}, ${path}:`, status, JSON.stringify(data).slice(0, 200));
  throw new Refusal(typeof data?.message === "string" ? `${APP} says: ${data.message.slice(0, 300)}` : `${APP} could not do that.`);
}

const act = (device: Pick<Device, "kind">, action: string, ids: readonly string[], more: object, signal: AbortSignal) =>
  ask("POST", `/api/services/${device.kind}/${action}`, signal, { entity_id: ids, ...more });

/**
 * It says yes even to a lamp that isn't there. So this looks what the devices
 * really say, until they are `right`, or the time is up.
 */
async function lookAgain(which: readonly Device[], right: (state: State) => boolean, seconds: number, signal: AbortSignal): Promise<{ device: Device; right: boolean }[]> {
  for (let i = 0; ; i += 1) {
    const now = await Promise.all(which.map(async (device) => ({ ...device, now: await stateOf(device.id, signal) })));
    const all = now.map((device) => ({ device, right: right(device.now) }));
    if (i >= seconds || all.every((one) => one.right)) return all;
    await pause(1_000, undefined, { signal });
  }
}

function outcome(all: { device: Device; right: boolean }[], title: string, more = ""): ToolResult {
  const wrong = all.filter((one) => !one.right);
  const text = quoted("the owner's home", all.map(({ device }) => `${device.name}: ${says(device)}`).join("\n"));
  if (!wrong.length) return { ok: true, summary: title, text: `DONE. ${more}This is how it is now:\n${text}` };
  const names = oneOf(wrong.map(({ device }) => device.name)).replace(" or ", " and ");
  return { ok: false, summary: `${title}: ${wrong.length === all.length ? "it didn't happen" : `not all of them (${names})`}`, text: `NOT DONE${wrong.length < all.length ? ` for ${names}` : ""}. ${APP} took the order, but this is how it is now:\n${text}` };
}

// ---- looking -----------------------------------------------------------------------------------------------------

const MOST_LINES = 80;

const homeDevices = tool<{ room?: string; search?: string }>({
  name: "home_devices", title: "Look at the home", risk: "look",
  description: "Lists the lamps, plugs, heating, blinds, doors and sensors in the owner's home, with their room and what they are doing now.",
  input: { type: "object", properties: { room: { type: "string", description: "Only this room", maxLength: 100 }, search: { type: "string", description: "A word from the name, or lamp, plug, heating, blind, door, sensor", maxLength: 100 } } },
  doing: ({ room }) => (room ? `Looking at the ${room}` : "Looking at the home"),
  async run({ room, search }, { signal }) {
    const near = inRoom(await devices(signal), room);
    const word = search?.trim().toLowerCase().replace(/s$/, "");
    const found = word ? near.filter((device) => wordOf(device) === word || device.name.toLowerCase().includes(word)) : near;
    const shown = found.length || !word ? found : meantBy(word, near, ({ name }) => name);
    if (!shown.length) return { ok: true, summary: `Looked for “${search}” in the home: nothing`, text: `Nothing here is called "${search}". There is: ${near.slice(0, 40).map(placeOf).join(", ")}.` };
    const lines = shown.slice(0, MOST_LINES).map((device) => `${device.room || "No room"}: ${device.name} (${wordOf(device)}${device.door ? ", always asks the owner" : ""}) ${says(device)}`);
    return {
      ok: true, summary: `Looked at ${shown.length} ${shown.length === 1 ? "device" : "devices"} in the home`,
      text: `${quoted("the owner's home", lines.join("\n"))}${shown.length > MOST_LINES ? `\nAnd ${shown.length - MOST_LINES} more. Name a room to see fewer.` : ""}`,
    };
  },
});

// ---- on and off --------------------------------------------------------------------------------------------------

interface Switching { device?: string; room?: string; kind?: "lamp" | "plug" | "fan" | "heating"; on: boolean }

const severalWords = (these: readonly Device[]) => (these.length === 1 ? these[0].name : `${these.length} ${wordOf(these[0])}s in ${these[0].room}`);

function chosen(all: readonly Device[], { device, room, kind }: Switching): { devices: Device[]; left: Device[]; words: string } {
  const several = device?.trim() ? severalAtOnce(all, device, room)?.filter((one) => SWITCHED.includes(one.kind)) : null;
  if (several?.length) return { devices: several, left: [], words: severalWords(several) };
  if (device?.trim()) {
    const one = theOne(all, device, room);
    if (!SWITCHED.includes(one.kind)) throw new Refusal(one.door ? `${one.name} is a door or a lock. Use home_door for it.` : `${one.name} can't be turned on or off.${one.kind === "cover" ? " Use home_set for it: 100 is open, 0 is closed." : ""}`);
    return { devices: [one], left: [], words: one.name };
  }
  if (!room?.trim()) throw new Refusal('Say which device or which room. For the whole home, give the room "everywhere".');
  const near = inRoom(all, room);
  const word = kind ?? "lamp";
  const fit = near.filter((one) => SWITCHED.includes(one.kind) && wordOf(one) === word);
  const devices = fit.filter(({ door }) => !door);
  const where = near === all ? "everywhere" : `in ${near[0].room}`;
  if (!devices.length) throw new Refusal(`There is no ${word} ${where}. There is: ${near.slice(0, 40).map(placeOf).join(", ")}.`);
  return { devices, left: fit.filter(({ door }) => door), words: devices.length === 1 ? devices[0].name : `${devices.length} ${word}s ${where}` };
}

const homeSwitch = tool<Switching>({
  name: "home_switch", title: "Turn something on or off", risk: "change",
  description: "Turns a lamp, plug, fan or the heating on or off: one device, or everything of a kind in a room or everywhere.",
  input: {
    type: "object", required: ["on"],
    properties: {
      device: { type: "string", description: "Its name, such as Bedside lamp. Leave it out for a whole room", maxLength: 100 }, room: { type: "string", description: "Such as Kitchen, or everywhere", maxLength: 100 },
      kind: { type: "string", enum: ["lamp", "plug", "fan", "heating"], description: "For a whole room. Lamps if left out" }, on: { type: "boolean", description: "true is on, false is off" },
    },
  },
  doing: ({ device, room, on }) => `Turning ${on ? "on" : "off"} ${device ?? `the ${room ?? "lamps"}`}`,
  async plan(input, { signal }) {
    const { devices: which, words } = chosen(await devices(signal), input);
    const [{ door, name }] = which;
    return {
      title: `Turn ${input.on ? "on" : "off"} ${words}`, verb: `Turn ${input.on ? "on" : "off"}`,
      lines: which.length > 1 ? which.map(placeOf) : [`Now: ${says(which[0])}`],
      stamp: JSON.stringify([input.on, which.map(({ id }) => id)]),
      ...(door ? { risk: "danger", final: true, why: `By its name, ${name} belongs to a door. Those never move without you.` } : { risk: "change" }),
    };
  },
  async run(input, { signal }) {
    const { devices: which, left, words } = chosen(await devices(signal), input);
    for (const kind of new Set(which.map((one) => one.kind))) await act({ kind }, input.on ? "turn_on" : "turn_off", which.flatMap((one) => (one.kind === kind ? one.id : [])), {}, signal);
    const all = await lookAgain(which, ({ state }) => !["unavailable", "unknown"].includes(state) && (state !== "off") === input.on, 5, signal);
    return outcome(all, `Turned ${input.on ? "on" : "off"} ${words}`, left.length ? `Left alone, because it belongs to a door: ${left.map(({ name }) => name).join(", ")}. ` : "");
  },
});

// ---- setting -----------------------------------------------------------------------------------------------------

interface Setting { device: string; value?: number; warmth?: "warm" | "neutral" | "cool" }
interface Order { action: string; more: object; words: string; right: (state: State) => boolean; seconds: number }

const KELVIN = { warm: 2_700, neutral: 4_000, cool: 5_500 };
const near = (a: unknown, b: number, by: number) => typeof a === "number" && Math.abs(a - b) <= by;
const CAN_STOP_HALFWAY = 4;
const ONE_COLOR = "its light has only one color";

function orderFor(device: Device, { value, warmth }: Setting): Order {
  const { name, kind, door, now: { attributes: about } } = device;
  if (door) throw new Refusal(`${name} is a door or a lock. Use home_door for it.`);
  if (value === undefined && !(warmth && kind === "light")) throw new Refusal(`Say what to set ${name} to${kind === "climate" ? ", in degrees" : ", from 0 to 100"}.`);
  if (kind !== "climate" && value !== undefined && !(value >= 0 && value <= 100)) throw new Refusal(`${name} takes a number from 0 to 100, not ${value}.`);
  if (kind === "light") {
    const modes: string[] = about.supported_color_modes ?? [];
    if (value === 0) return { action: "turn_off", more: {}, words: "off", right: ({ state }) => state === "off", seconds: 5 };
    if (value !== undefined && modes.every((mode) => mode === "onoff") && modes.length) throw new Refusal(`${name} can only be on or off. Use home_switch.`);
    const oneColor = Boolean(warmth) && modes.length > 0 && modes.every((mode) => mode === "onoff" || mode === "brightness");
    if (oneColor && value === undefined) throw new Refusal(`${name} can't change how warm its light is.`);
    const kelvin = warmth && !oneColor && Math.min(about.max_color_temp_kelvin ?? 6_500, Math.max(about.min_color_temp_kelvin ?? 2_000, KELVIN[warmth]));
    return {
      action: "turn_on", more: { ...(value === undefined ? {} : { brightness_pct: value }), ...(kelvin ? { color_temp_kelvin: kelvin } : {}) },
      words: [value === undefined ? "" : `${value}%`, oneColor ? ONE_COLOR : warmth ?? ""].filter(Boolean).join(", "), seconds: 5,
      right: ({ state, attributes }) => state === "on" && (value === undefined || near((attributes.brightness ?? 0) / 2.55, value, 3)),
    };
  }
  if (kind === "climate") {
    const [low, high] = [about.min_temp ?? -Infinity, about.max_temp ?? Infinity], asked = value!;
    // Somebody who says 22 to a thermostat of 45 to 95 degrees counts in Celsius, and the other way round.
    const there = asked >= low && asked <= high ? asked : [asked * 1.8 + 32, (asked - 32) / 1.8].map((one) => Math.round(one)).find((one) => one >= low && one <= high);
    if (there === undefined || (there !== asked && (asked < 5 || asked > 95))) throw new Refusal(`${name} takes ${low} to ${high} degrees, not ${asked}.`);
    // One that heats and cools keeps the room between two temperatures.
    const half = about.target_temp_low != null && about.temperature == null ? (about.target_temp_high - about.target_temp_low) / 2 : null;
    return {
      action: "set_temperature", more: half === null ? { temperature: there } : { target_temp_low: there - half, target_temp_high: there + half }, words: `${there} degrees${there === asked ? "" : ` (${asked} ${there > asked ? "Celsius" : "Fahrenheit"})`}`, seconds: 5,
      right: ({ attributes }) => near(half === null ? attributes.temperature : (attributes.target_temp_low + attributes.target_temp_high) / 2, there, 0.5),
    };
  }
  if (kind === "cover") {
    const end = value === 0 || value === 100;
    if (!end && !(about.supported_features & CAN_STOP_HALFWAY)) throw new Refusal(`${name} can't stop halfway: 100 opens it, 0 closes it.`);
    return {
      action: end ? (value ? "open_cover" : "close_cover") : "set_cover_position", more: end ? {} : { position: value }, words: value === 100 ? "open" : value === 0 ? "closed" : `${value}% open`, seconds: 25,
      right: ({ state, attributes }) => (attributes.current_position == null ? state === (value ? "open" : "closed") : near(attributes.current_position, value!, 3)),
    };
  }
  if (kind === "fan") return { action: "set_percentage", more: { percentage: value }, words: `${value}%`, seconds: 5, right: ({ state, attributes }) => (value ? near(attributes.percentage, value, 20) : state === "off") };
  throw new Refusal(`${name} has nothing to set. Lamps, blinds, fans and the heating do.`);
}

interface Told { device: Device; order: Order }
/** One device, or the lamps of a room. Those that can't follow stay as they are (`left`), and that is said. */
function ordersFor(all: readonly Device[], input: Setting): { orders: Told[]; left: Device[]; words: string } {
  const several = severalAtOnce(all, input.device);
  if (!several) { const device = theOne(all, input.device), order = orderFor(device, input); return { orders: [{ device, order }], left: [], words: order.words }; }
  let why: unknown;
  const left: Device[] = [];
  const orders = several.flatMap((device) => { try { return [{ device, order: orderFor(device, input) }]; } catch (error) { why = error; left.push(device); return []; } });
  if (!orders.length) throw why;
  return { orders, left, words: (orders.find(({ order }) => !order.words.includes(ONE_COLOR)) ?? orders[0]).order.words };
}

const homeSet = tool<Setting>({
  name: "home_set", title: "Set a lamp, blind or the heating", risk: "change",
  description: "Sets how bright a lamp is, how far a blind is open or how fast a fan runs (0 to 100), or the temperature of the heating in degrees. Cozy means: the lights of that room to 30, warm.",
  input: {
    type: "object", required: ["device"],
    properties: {
      device: { type: "string", description: "Its name, such as Thermostat, or the lights in the kitchen", maxLength: 100 }, value: { type: "number", description: "0 to 100, or degrees for the heating" },
      warmth: { type: "string", enum: ["warm", "neutral", "cool"], description: "The color of a lamp's light" },
    },
  },
  doing: ({ device }) => `Setting ${device}`,
  async plan(input, { signal }) {
    const { orders, left, words } = ordersFor(await devices(signal), input), which = orders.map(({ device }) => device);
    return {
      title: `Set ${severalWords(which)} to ${words}`, verb: which.length > 1 ? "Set them" : "Set it", risk: "change",
      lines: [...which.length > 1 ? which.map((one) => `${placeOf(one)}, now: ${says(one)}`) : [`Now: ${says(which[0])}`], ...left.map(({ name }) => `${name} can't do that and stays as it is`)], stamp: JSON.stringify([...which.map(({ id }) => id), input.value, input.warmth]),
    };
  },
  async run(input, { signal }) {
    const { orders, left, words } = ordersFor(await devices(signal), input), which = orders.map(({ device }) => device), [{ order: { right, seconds } }] = orders;
    for (const { device, order } of orders) await act(device, order.action, [device.id], order.more, signal);
    return outcome(await lookAgain(which, right, seconds, signal), `Set ${severalWords(which)} to ${words}`, left.length ? `${left.map(({ name }) => name).join(", ")} can't do that and stays as it is: say so. ` : "");
  },
});

// ---- doors -------------------------------------------------------------------------------------------------------

type DoorAction = "open" | "close" | "lock" | "unlock";
const DOORS: Record<string, Partial<Record<DoorAction, { action: string; then: string }>>> = {
  cover: { open: { action: "open_cover", then: "open" }, close: { action: "close_cover", then: "closed" } },
  valve: { open: { action: "open_valve", then: "open" }, close: { action: "close_valve", then: "closed" } },
  lock: { lock: { action: "lock", then: "locked" }, unlock: { action: "unlock", then: "unlocked" } },
};

function doorFor(all: readonly Device[], wish: string, action: DoorAction) {
  // "Open the garage" means the door, and not the plug beside it.
  const able = fitting(all, wish).filter((one) => one.door && DOORS[one.kind]?.[action]);
  const door = able.length === 1 ? able[0] : theOne(all, wish);
  const does = DOORS[door.kind]?.[action];
  if (!door.door) throw new Refusal(`${door.name} isn't a door. Use home_switch or home_set for it.`);
  if (!does) throw new Refusal(SWITCHED.includes(door.kind) ? `${door.name} is a plain switch. Use home_switch for it: the owner is asked there, too.` : DOORS[door.kind] ? `${door.name} can't do that. It can: ${oneOf(Object.keys(DOORS[door.kind]))}.` : `${door.name} is only used in Home Assistant itself.`);
  return { door, ...does };
}

const homeDoor = tool<{ device: string; action: DoorAction }>({
  name: "home_door", title: "Open or lock a door", risk: "danger",
  description: "Opens, closes, locks or unlocks a door, gate or garage. The owner is always asked first.",
  input: { type: "object", required: ["device", "action"], properties: { device: { type: "string", description: "Its name, such as Garage door", maxLength: 100 }, action: { type: "string", enum: ["open", "close", "lock", "unlock"], description: "What to do" } } },
  doing: ({ device, action }) => `Asking to ${action} ${device}`,
  async plan({ device, action }, { signal }) {
    const { door } = doorFor(await devices(signal), device, action);
    const verb = action[0].toUpperCase() + action.slice(1);
    return { title: `${verb} ${placeOf(door)}`, verb: `${verb} it`, risk: "danger", final: true, why: "Doors never move without you.", lines: [`Now: ${says(door)}`], stamp: JSON.stringify([door.id, action]) };
  },
  async run({ device, action }, { signal }) {
    const { door, action: order, then } = doorFor(await devices(signal), device, action);
    await act(door, order, [door.id], {}, signal);
    const all = await lookAgain([door], ({ state }) => state === then, 30, signal);
    const [{ device: { now: { state } } }] = all;
    if (/ing$/.test(state)) return { ok: true, summary: `${door.name} is ${state}`, text: `UNKNOWN. ${door.name} is still ${state} after 30 seconds. Look again with home_devices in a moment.` };
    return outcome(all, `${door.name} is ${then}`);
  },
});

export const homeTools: readonly Tool[] = [homeDevices, homeSwitch, homeSet, homeDoor];
