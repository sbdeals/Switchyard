import "server-only";
import { createHash } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { z } from "zod";
import { AgentError, conflict } from "../errors";
import type { ToolContext, ToolHandler, ToolHandlers, ToolInput, ToolResult } from "./contract";
import { kitClient } from "./kit-client";
import { meantBy, oneOf, sameName, wordsOf } from "./names";

type Client = ReturnType<typeof kitClient>;
const label = z.string().trim().min(1).max(100).regex(/[\p{L}\p{N}]/u);
const listing = z.strictObject({ room: label.optional(), search: label.optional() });
const switching = z.strictObject({
  device: label.optional(), room: label.optional(), kind: z.enum(["lamp", "plug", "fan", "heating"]).optional(), on: z.boolean(),
}).refine(({ device, room }) => device || room);
const setting = z.strictObject({
  device: label, value: z.number().optional(), warmth: z.enum(["warm", "neutral", "cool"]).optional(),
}).refine(({ value, warmth }) => value !== undefined || warmth);
const doorAction = z.strictObject({ device: label, action: z.enum(["open", "close", "lock", "unlock"]) });

const number = z.number().nullish();
const stateSchema = z.object({
  entity_id: z.string(), state: z.string().min(1),
  attributes: z.object({
    friendly_name: z.string().nullish(), device_class: z.string().nullish(), unit_of_measurement: z.string().nullish(),
    brightness: number, supported_color_modes: z.array(z.string()).nullish(), color_temp_kelvin: number,
    min_color_temp_kelvin: number, max_color_temp_kelvin: number, percentage: number, percentage_step: number,
    temperature: number, current_temperature: number, target_temp_low: number, target_temp_high: number,
    min_temp: number, max_temp: number, current_position: number, supported_features: number,
  }),
});
type State = z.infer<typeof stateSchema>;
interface Device {
  id: string;
  name: string;
  room: string;
  kind: string;
  door: boolean;
  now: State;
}
class HomeError extends Error {}
const clean = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>\x60]/gu, " ").trim().slice(0, 150);
const words = new Map(Object.entries({
  light: "lamp", switch: "plug", input_boolean: "switch", fan: "fan", climate: "heating",
  humidifier: "humidifier", cover: "blind", media_player: "player", binary_sensor: "sensor",
}));
const wordOf = ({ kind, door }: Device) => door && kind === "cover" ? "door" : words.get(kind) ?? kind.replaceAll("_", " ");
const switched = ["light", "switch", "input_boolean", "fan", "climate", "humidifier"];
const relays = ["switch", "input_boolean"];
// A garage opener can be exposed as a switch. Check the configured ID as well as the current display name.
const doorName = /(?<!out|in)doors?\b|\bgates?\b|garage|\blocks?\b|tür(?!kis)|\btor\b|(garten|hof|einfahrts?|roll)tor|schloss|\bporte\b|portail|serrure|puerta|port[oó]n|cochera|cerradura|\bporta\b|port[aã]o|cancello|serratura|deur|poort/iu;
const lampName = /light|lamp|licht|leuchte|lumi[eè]re|luz|luce/iu;
function isDoor(kind: string, name: string, state: State) {
  if (["lock", "valve", "alarm_control_panel", "siren"].includes(kind)) return true;
  if (kind !== "cover" && !relays.includes(kind)) return false;
  if (["gate", "garage", "garage_door", "door"].includes(state.attributes.device_class ?? "")) return true;
  return [name, state.entity_id.split(".")[1].replaceAll("_", " ")].some((value) => doorName.test(value) && !lampName.test(value));
}

async function stateOf(client: Client, id: string) {
  const parsed = stateSchema.safeParse(await client.request<unknown>("GET", `/api/states/${id}`));
  if (!parsed.success || parsed.data.entity_id !== id) throw new HomeError("Home Assistant returned unexpected device data.");
  return parsed.data;
}

// Read only configured IDs. Bound concurrency even in large homes.
async function mapAll<T, U>(items: T[], work: (item: T) => Promise<U>) {
  const results: U[] = [];
  for (let i = 0; i < items.length; i += 8) results.push(...await Promise.all(items.slice(i, i + 8).map(work)));
  return results;
}
async function devices(client: Client) {
  const ids = [...new Set(client.entities)].filter((id) => /^[a-z0-9_]+\.[a-z0-9_]+$/.test(id) && !id.startsWith("todo."));
  if (!ids.length) throw new HomeError("No devices are configured for this project.");
  const all = await mapAll(ids, async (id): Promise<Device> => {
    const now = await stateOf(client, id), kind = id.split(".")[0];
    const name = clean(now.attributes.friendly_name ?? "") || id;
    return { id, kind, name, room: clean(client.rooms[id] ?? ""), door: isDoor(kind, name, now), now };
  });
  return all.sort((a, b) => a.room.localeCompare(b.room) || a.name.localeCompare(b.name));
}

const senses = new Map(Object.entries({
  motion: ["movement", "no movement"], occupancy: ["occupied", "unoccupied"], presence: ["present", "absent"],
  door: ["open", "closed"], window: ["open", "closed"], garage_door: ["open", "closed"], opening: ["open", "closed"],
  moisture: ["wet", "dry"], smoke: ["SMOKE", "no smoke"], gas: ["GAS", "no gas"],
  carbon_monoxide: ["CARBON MONOXIDE", "no carbon monoxide"], battery: ["battery low", "battery OK"], problem: ["problem", "OK"],
}));
const answers = ({ state }: State) => !["unavailable", "unknown"].includes(state);
function describe({ kind, now }: Device) {
  const { attributes: a, state } = now;
  if (!answers(now)) return state;
  if (kind === "light" && state === "on" && a.brightness != null) return `on, ${Math.round(a.brightness / 2.55)}%${a.color_temp_kelvin ? `, ${a.color_temp_kelvin} K` : ""}`;
  if (kind === "fan" && state === "on" && a.percentage != null) return `on, ${a.percentage}%`;
  if (kind === "cover" && state === "open" && a.current_position != null) return `${a.current_position}% open`;
  if (kind === "climate") {
    const target = a.temperature ?? (a.target_temp_low != null && a.target_temp_high != null ? `${a.target_temp_low} to ${a.target_temp_high}` : null);
    return [clean(state).replaceAll("_", " and "), a.current_temperature == null ? "" : `now ${a.current_temperature} degrees`,
      target == null ? "" : `set to ${target} degrees`].filter(Boolean).join(", ");
  }
  if (kind === "binary_sensor" && (state === "on" || state === "off")) {
    return senses.get(a.device_class ?? "")?.[state === "on" ? 0 : 1] ?? state;
  }
  return clean(`${state} ${a.unit_of_measurement ?? ""}`);
}

const roomsOf = (all: Device[]) => [...new Set(all.map(({ room }) => room))].filter(Boolean);
const everywhere = /^(everywhere|all( the)?( rooms)?|(the |my )?(whole |entire )?(house|home|flat|apartment|place))$/i;
const place = ({ name, room }: Device) => room ? `${name} (${room})` : name;
function inRoom(all: Device[], room?: string) {
  const rooms = roomsOf(all);
  if (!room || (everywhere.test(room) && !rooms.some((name) => sameName(name, room)))) return all;
  const matches = meantBy(room, rooms, (name) => name, ["room"]);
  if (!matches.length) throw new HomeError(`No such room. Available rooms include ${rooms.slice(0, 40).join(", ") || "none"}.`);
  if (matches.length > 1) throw new HomeError(`Choose the room, ${oneOf(matches.slice(0, 6))}.`);
  return all.filter((device) => device.room === matches[0]);
}

const kindWords: [string, RegExp][] = [
  ["lamp", /\b(lights?|lamps?|lighting)\b/i], ["blind", /\b(blinds?|curtains?|shades?|shutters?)\b/i],
  ["heating", /\b(heating|heaters?|thermostats?|radiators?)\b/i], ["fan", /\bfans?\b/i],
  ["plug", /\b(plugs?|sockets?|outlets?)\b/i],
];
const kindOf = (wish: string) => kindWords.find(([, expression]) => expression.test(wish))?.[0];
const plural = /\b(lights|lamps|lighting|blinds|curtains|shades|shutters|fans|plugs|sockets|outlets|heaters|radiators|thermostats)\b/i;
const filler = /^(the|my|our|a|an|all|both|every|each|in|of|at|on|to|for|and|please|now|room|switch(es)?|doors?|gates?|locks?)$/;
function specific(wish: string, room = "") {
  const words = wordsOf(room);
  return wordsOf(wish).filter((word) => !kindOf(word) && !filler.test(word) &&
    !meantBy(word, words, (part) => part).length).join(" ");
}

function unique(matches: Device[]) {
  if (matches.length === 1) return matches[0];
  if (!matches.length) throw new HomeError("No matching device. Check home_devices for the available names.");
  throw new HomeError(`Several devices match. Choose ${oneOf(matches.slice(0, 6).map(place))}.`);
}

function exact(devices: Device[], wish: string) {
  // An explicit entity ID must never fall back to another device.
  if (/^[a-z0-9_]+\.[a-z0-9_]+$/i.test(wish)) return [unique(devices.filter((d) => d.id === wish.toLowerCase()))];
  return devices.filter((d) => sameName(d.name, wish));
}

function select(all: Device[], wish: string, room?: string) {
  const nearby = inRoom(all, room);
  const same = exact(nearby, wish);
  if (same.length) return [unique(same)];
  const kind = kindOf(wish);
  const requestedRoom = room ? "" : specific(wish);
  const rooms = requestedRoom ? meantBy(requestedRoom, roomsOf(nearby), (name) => name, ["room"]) : [];
  const here = room && nearby !== all ? nearby[0]?.room : rooms.length === 1 ? rooms[0] : "";
  let matches: Device[];
  if (kind && !specific(wish, here) && (!requestedRoom || here)) {
    matches = nearby.filter((d) => wordOf(d) === kind && (!here || d.room === here));
  } else {
    // The room and type alone must not turn "coffee machine plug" into "fridge plug".
    matches = meantBy(wish, nearby, (d) => `${d.name} ${d.room}`).filter((d) => {
      const detail = specific(wish, d.room);
      return (!kind || wordOf(d) === kind) &&
        (!detail || meantBy(detail, [d], ({ name }) => specific(name) || name).length);
    });
  }
  if (plural.test(wish) && kind && new Set(matches.map((d) => d.room)).size === 1) {
    const group = matches.filter((d) => !d.door);
    if (group.length) return group;
  }
  return [unique(matches)];
}

interface Order {
  targets: Device[];
  action: string;
  fields?: Record<string, number>;
  matches: (now: State) => boolean;
  seconds?: number;
}
interface Plan { orders: Order[]; notes: string[]; partial?: boolean }
const near = (reading: number | null | undefined, value: number, tolerance: number) =>
  reading != null && Math.abs(reading - value) <= tolerance;

function switchPlan(all: Device[], { device, on, room, kind = "lamp" }: z.infer<typeof switching>): Plan {
  const candidates = device ? select(all, device, room) : inRoom(all, room).filter((d) => wordOf(d) === kind);
  const reserved = candidates.filter((d) => d.door);
  const targets = candidates.filter((d) => !d.door);
  if (!targets.length && reserved.length) throw new HomeError("Use home_door for doors, locks and door relays.");
  if (!targets.length || targets.some((d) => !switched.includes(d.kind))) {
    throw new HomeError("No matching switchable device. Use home_set for blinds.");
  }
  const orders = [...new Set(targets.map((d) => d.kind))].map((domain): Order => ({
    targets: targets.filter((d) => d.kind === domain), action: on ? "turn_on" : "turn_off",
    matches: ({ state }) => on ? (domain === "climate" ? state !== "off" : state === "on") : state === "off",
  }));
  return { orders, notes: reserved.map((d) => `Skipped door relay ${d.name}.`) };
}

const kelvins = { warm: 2700, neutral: 4000, cool: 5500 };
function settingOrder(device: Device, { value, warmth }: z.infer<typeof setting>, notes: string[]): Order {
  const { name, kind, now: { attributes: a } } = device;
  const targets = [device];
  if (device.door) throw new HomeError("Use home_door for doors, locks and door relays.");
  if (kind !== "climate" && value !== undefined && (value < 0 || value > 100)) throw new HomeError("Choose a value from 0 to 100.");
  if (kind === "light") {
    if (value === 0) return { targets, action: "turn_off", matches: ({ state }) => state === "off" };
    const modes = a.supported_color_modes ?? [];
    if (modes.length && modes.every((mode) => mode === "onoff")) throw new HomeError(`${name} only supports on and off. Use home_switch.`);
    const fixed = modes.length && modes.every((mode) => ["brightness", "onoff"].includes(mode));
    if (warmth && fixed) {
      if (value === undefined) throw new HomeError(`${name} cannot change color temperature.`);
      notes.push(`${name} has fixed color temperature. Only brightness was requested from it.`);
    }
    const temp = !warmth || fixed ? undefined : Math.min(a.max_color_temp_kelvin ?? 6500, Math.max(a.min_color_temp_kelvin ?? 2000, kelvins[warmth]));
    const fields: Record<string, number> = {};
    if (value !== undefined) fields.brightness_pct = value;
    if (temp !== undefined) fields.color_temp_kelvin = temp;
    return {
      targets, action: "turn_on", fields,
      matches: ({ state, attributes }) => state === "on" &&
        (value === undefined || near(attributes.brightness, value * 2.55, 8)) &&
        (temp === undefined || near(attributes.color_temp_kelvin, temp, 100)),
    };
  }
  if (value === undefined || warmth) throw new HomeError("Choose a number for this device. Only lamps support warmth.");
  if (kind === "climate") {
    const min = a.min_temp ?? -Infinity, max = a.max_temp ?? Infinity;
    const inRange = (n: number) => n >= min && n <= max;
    // Convert only when the value cannot be used in the thermostat's own units.
    const target = inRange(value) ? value : value >= 5 && value <= 95
      ? [value * 1.8 + 32, (value - 32) / 1.8].map(Math.round).find(inRange) : undefined;
    if (target === undefined) throw new HomeError(`Temperature is outside the range for ${name}.`);
    if (a.temperature == null && a.target_temp_low != null && a.target_temp_high != null) {
      const half = (a.target_temp_high - a.target_temp_low) / 2;
      if (half < 0 || !inRange(target - half) || !inRange(target + half)) throw new HomeError(`The requested range exceeds ${name}'s limits.`);
      return {
        targets, action: "set_temperature", fields: { target_temp_low: target - half, target_temp_high: target + half },
        matches: ({ attributes }) => near(attributes.target_temp_low, target - half, 0.5) && near(attributes.target_temp_high, target + half, 0.5),
      };
    }
    return { targets, action: "set_temperature", fields: { temperature: target }, matches: ({ attributes }) => near(attributes.temperature, target, 0.5) };
  }
  if (kind === "cover") {
    const end = value === 0 || value === 100;
    if (!end && !((a.supported_features ?? 0) & 4)) throw new HomeError(`${name} only supports 0 (closed) or 100 (open).`);
    return {
      targets, action: end ? value ? "open_cover" : "close_cover" : "set_cover_position", seconds: 25,
      fields: end ? {} : { position: value },
      matches: ({ state, attributes }) => state === (value ? "open" : "closed") &&
        (attributes.current_position == null ? end : near(attributes.current_position, value, 3)),
    };
  }
  if (kind === "fan") return {
    targets, action: "set_percentage", fields: { percentage: value },
    matches: ({ state, attributes }) => value ? state === "on" && near(attributes.percentage, value, Math.min(20, (a.percentage_step ?? 6) / 2)) : state === "off",
  };
  throw new HomeError(`${name} has no supported setting.`);
}

function setPlan(all: Device[], input: z.infer<typeof setting>): Plan {
  const notes: string[] = [];
  const orders: Order[] = [];
  for (const d of select(all, input.device)) {
    try { orders.push(settingOrder(d, input, notes)); }
    catch (error) {
      if (!(error instanceof HomeError)) throw error;
      notes.push(`Skipped ${d.name}. ${error.message}`);
    }
  }
  if (!orders.length) throw new HomeError(notes.join(" "));
  return { orders, notes, partial: notes.length > 0 };
}

function doorPlan(all: Device[], { device, action }: z.infer<typeof doorAction>): Plan {
  const same = exact(all, device);
  // Door operations accept exact names and literal words, never approximate spelling.
  const tokens = wordsOf(device).filter((word) => !["the", "our", "my", "in"].includes(word));
  const candidates = same.length ? same : all.filter((d) => d.door && tokens.length &&
    tokens.every((word) => wordsOf(`${d.name} ${d.room}`).includes(word)));
  const locking = action === "lock" || action === "unlock";
  const direct = candidates.filter((d) => locking ? d.kind === "lock" : ["cover", "valve"].includes(d.kind));
  const target = unique(direct.length ? direct : candidates);
  const { kind } = target;
  if (!target.door) throw new HomeError("Use home_set or home_switch for this device.");
  const targets = [target];
  if (locking && kind === "lock") {
    return { notes: [], orders: [{ targets, action, seconds: 30, matches: ({ state }) => state === `${action}ed` }] };
  }
  if (!locking && ["cover", "valve"].includes(kind)) {
    return { notes: [], orders: [{
      targets, action: `${action}_${kind}`, seconds: 30,
      matches: ({ state }) => state === (action === "open" ? "open" : "closed"),
    }] };
  }
  if (!locking && relays.includes(kind) && same.length === 1) {
    const expected = action === "open" ? "on" : "off";
    return {
      notes: ["Only the relay state can be checked. The physical door position is unknown."], partial: true,
      orders: [{ targets, action: `turn_${expected}`, matches: ({ state }) => state === expected }],
    };
  }
  throw new HomeError("That action is unavailable. Use lock or unlock for a lock, open or close for a gate, door or named relay.");
}

async function plan(client: Client, name: string, input: ToolInput): Promise<Plan> {
  if (name === "home_switch") {
    const parsed = switching.parse(input);
    return switchPlan(await devices(client), parsed);
  }
  if (name === "home_set") {
    const parsed = setting.parse(input);
    return setPlan(await devices(client), parsed);
  }
  if (name === "home_door") {
    const parsed = doorAction.parse(input);
    return doorPlan(await devices(client), parsed);
  }
  throw new HomeError("Unknown home action.");
}

function stamp(client: Client, { orders }: Plan) {
  return createHash("sha256").update(client.stamp).update(JSON.stringify(orders.map(({ action, fields, targets }) => [
    action, fields, targets.map(({ id, room, name, door, now }) => [id, room, name, door, now]),
  ]))).digest("hex");
}

export async function homeStamp(name: string, input: ToolInput, ctx: ToolContext): Promise<string> {
  ctx.signal.throwIfAborted();
  try {
    const client = kitClient(ctx, "home");
    return stamp(client, await plan(client, name, input));
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (error instanceof AgentError) throw error;
    throw new AgentError(400, "Check the home action and the selected device in home_devices.");
  }
}

async function execute(client: Client, plan: Plan, ctx: ToolContext): Promise<ToolResult> {
  if (ctx.expectedStamp !== stamp(client, plan)) conflict();
  const { orders, notes, partial } = plan;
  // Send each command once. An accepted request does not mean the device responded.
  try {
    for (const { targets, action, fields } of orders) {
      ctx.signal.throwIfAborted();
      await client.request("POST", `/api/services/${targets[0].kind}/${action}`, {
        json: { entity_id: targets.map((d) => d.id), ...fields },
      });
    }
    const checks = orders.flatMap(({ targets, matches }) => targets.map((target) => ({ target, matches })));
    const seconds = Math.max(...orders.map((order) => order.seconds ?? 5));
    for (let attempt = 0; ; attempt++) {
      ctx.signal.throwIfAborted();
      const results = await mapAll(checks, async ({ target, matches }) => {
        const now = await stateOf(client, target.id);
        return { device: { ...target, now }, verified: answers(now) && matches(now) };
      });
      const complete = results.every((result) => result.verified);
      if (complete || attempt === seconds) {
        const lines = results.map(({ device, verified }) =>
          `${place(device)}: ${describe(device)}${verified ? "" : " (unconfirmed)"}`);
        const status = !complete ? "Could not verify the requested change. Check home_devices." : partial ? "Partially completed." : "Done.";
        return { ok: complete && !partial, text: [status, ...notes, ...lines].join("\n") };
      }
      await pause(1000, undefined, { signal: ctx.signal });
    }
  } catch {
    ctx.signal.throwIfAborted();
    return { ok: false, text: "Home Assistant could not confirm the change. Check home_devices before repeating any action." };
  }
}

async function list(client: Client, input: ToolInput): Promise<ToolResult> {
  const { room, search } = listing.parse(input);
  const nearby = inRoom(await devices(client), room);
  const word = search?.toLowerCase().replace(/s$/, "");
  let found = !word ? nearby : nearby.filter((d) => wordOf(d) === word || (word === "door" && d.door) ||
    d.name.toLowerCase().includes(word) || d.id === word || kindOf(word) === wordOf(d));
  if (word && !found.length) found = meantBy(word, nearby, (d) => d.name);
  if (!found.length) return { ok: true, text: "No matching devices." };
  const lines = found.slice(0, 80).map((d) =>
    `${d.room || "No room"}: ${d.name} (${wordOf(d)}${d.door ? ", use home_door" : ""}) ${describe(d)} [${d.id}]`);
  if (found.length > lines.length) lines.push(`${found.length - lines.length} more. Filter by room or search.`);
  return { ok: true, text: lines.join("\n") };
}

function handler(name: string): ToolHandler {
  return async (input, ctx) => {
    ctx.signal.throwIfAborted();
    try {
      const client = kitClient(ctx, "home");
      const result = name === "home_devices" ? await list(client, input) : await execute(client, await plan(client, name, input), ctx);
      ctx.signal.throwIfAborted();
      return { ...result, text: ctx.redact(result.text) };
    } catch (error) {
      ctx.signal.throwIfAborted();
      if (error instanceof AgentError) throw error;
      const text = error instanceof HomeError ? error.message : error instanceof z.ZodError
        ? "Check the device or room and the requested value or action." : "Home Assistant could not load the device state.";
      return { ok: false, text: ctx.redact(text) };
    }
  };
}

export const homeTools: ToolHandlers = {
  home_devices: handler("home_devices"),
  home_switch: handler("home_switch"),
  home_set: handler("home_set"),
  home_door: handler("home_door"),
};
