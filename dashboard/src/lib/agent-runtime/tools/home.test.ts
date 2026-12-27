import { setTimeout as pause } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolContext } from "./contract";
import { homeStamp, homeTools } from "./home";

vi.mock("server-only", () => ({}));
vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn(async () => undefined) }));

const token = "offline-home-token";
const ctx = {
  projectId: "project", organizationId: "org", actorId: "user", role: "owner",
  snapshot: { scope: { projectId: "project" } }, signal: new AbortController().signal,
  redact: (text: string) => text.replaceAll("secret-label", "[hidden]"),
} as ToolContext;
type State = { entity_id: string; state: string; attributes: Record<string, unknown> };
let house: Record<string, State>, rooms: Record<string, string>;
function add(id: string, name: string, room: string, state = "off", attrs: object = {}) {
  rooms[id] = room;
  house[id] = { entity_id: id, state, attributes: { friendly_name: name, ...attrs } };
}
function configure(entities = Object.keys(house), url = "https://home.example.org") {
  vi.stubEnv("SWITCHYARD_AGENT_KITS", JSON.stringify([{
    projectId: "project", organizationId: "org", home: { url, token, entities, rooms },
  }]));
}

interface Command { path: string; body: { entity_id: string[] } }
const commands: Command[] = [];
const reads: string[] = [];
async function reviewed(tool: string, input: Record<string, unknown>) {
  const expectedStamp = await homeStamp(tool, input, ctx);
  return homeTools[tool](input, { ...ctx, expectedStamp });
}
let afterPost: () => void;
const fetchMock = vi.fn(async (url: URL, init: RequestInit) => {
  expect(["https://home.example.org", "https://replacement.example.org"]).toContain(url.origin);
  expect(init.headers).toMatchObject({ Authorization: `Bearer ${token}` });
  expect(init.redirect).toBe("error");
  if (init.method === "POST") {
    commands.push({ path: url.pathname, body: JSON.parse(String(init.body)) });
    afterPost();
    return Response.json([]);
  }
  expect(init.method).toBe("GET");
  expect(url.pathname).toMatch(/^\/api\/states\//);
  const id = url.pathname.split("/").at(-1)!;
  reads.push(id);
  return house[id] ? Response.json(house[id]) : new Response(null, { status: 404 });
});
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetchMock);
  house = {};
  rooms = {};
  afterPost = () => {};
  reads.length = 0;
  commands.length = 0;
  add("light.bed", "Bedside lamp", "Bedroom", "off", { supported_color_modes: ["color_temp"] });
  add("light.kitchen", "Kitchen lights", "Kitchen", "on", { brightness: 102 });
  add("light.counter", "Counter light", "Kitchen", "on");
  add("switch.fridge", "Fridge", "Kitchen", "on");
  add("switch.opener", "Garage opener", "Office");
  add("switch.desk", "Desk plug", "Office");
  add("switch.garage_light", "Garage light", "Outside");
  add("fan.kitchen", "Kitchen fan", "Kitchen", "off", { percentage: 0 });
  add("climate.heat", "Thermostat", "Living Room", "heat", { temperature: 20, current_temperature: 19.5, min_temp: 7, max_temp: 35 });
  add("climate.both", "Air conditioner", "Bedroom", "heat_cool", { target_temp_low: 20, target_temp_high: 24, min_temp: 7, max_temp: 35 });
  add("cover.blind", "Living room blind", "Living Room", "open", { current_position: 70, supported_features: 15 });
  add("cover.curtain", "Bedroom curtains", "Bedroom", "open", { supported_features: 3 });
  add("cover.garage", "Garage door", "Outside", "closed", { device_class: "garage" });
  add("lock.front", "Front door", "Hall", "locked");
  add("valve.main", "Water supply", "Hall", "open");
  add("sensor.out", "Outside temperature", "Outside", "7.3", { unit_of_measurement: "°C", private_note: "never disclose" });
  add("binary_sensor.yard", "Backyard movement", "Outside", "on", { device_class: "motion" });
  add("todo.shopping_list", "Shopping list", "Kitchen", "0");
  configure();
  add("light.hidden", "Hidden lamp", "Kitchen");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("scoped Home Assistant devices", () => {
  it("reads only configured entities and presents selected state fields", async () => {
    const { ok, text } = await homeTools.home_devices({}, ctx);
    expect(ok).toBe(true);
    expect(reads).not.toContain("light.hidden");
    expect(reads).not.toContain("todo.shopping_list");
    expect(text).not.toMatch(/Hidden lamp|Shopping list|never disclose/);
    for (const line of [
      "Kitchen: Kitchen lights (lamp) on, 40%", "Bedroom: Air conditioner (heating) heat and cool, set to 20 to 24 degrees",
      "Outside: Garage door (door, use home_door) closed", "Office: Garage opener (plug, use home_door) off",
      "Outside: Garage light (plug) off", "Hall: Front door (lock, use home_door) locked",
      "Outside: Outside temperature (sensor) 7.3 °C", "Outside: Backyard movement (sensor) movement",
    ]) expect(text).toContain(line);
    expect(commands).toHaveLength(0);
  });

  it("finds rooms and devices by name or type and redacts labels", async () => {
    const { text } = await homeTools.home_devices({ room: "the kitchn", search: "lamps" }, ctx);
    expect(text).toContain("Kitchen lights");
    expect(text).not.toMatch(/Bedside|Fan|Hidden/i);
    expect((await homeTools.home_devices({ search: "temprature" }, ctx)).text).toContain("Outside temperature");
    house["sensor.out"].attributes.friendly_name = "secret-label\n<unsafe>";
    const result = await homeTools.home_devices({}, ctx);
    expect(result.text).toContain("[hidden]");
    expect(result.text).not.toMatch(/secret-label|<unsafe>/);
    expect((await homeTools.home_devices({ room: "Attic" }, ctx)).ok).toBe(false);
  });

  it("fails closed on the wrong project, organization or unexpected response identity", async () => {
    await expect(homeTools.home_devices({}, { ...ctx, organizationId: "other" })).rejects.toThrow(/not configured/);
    await expect(homeTools.home_devices({}, { ...ctx, projectId: "other" })).rejects.toThrow(/denied/);
    expect(fetchMock).not.toHaveBeenCalled();
    house["light.bed"] = house["light.hidden"];
    const result = await homeTools.home_switch({ room: "Bedroom", on: true }, ctx);
    expect(result.ok).toBe(false);
    expect(result.text).not.toContain("Hidden");
    expect(commands).toEqual([]);
  });
});

describe("home_switch", () => {
  it("defaults a room to its lamps and groups exact targets", async () => {
    afterPost = () => { house["light.kitchen"].state = house["light.counter"].state = "off"; };
    expect((await reviewed("home_switch", { room: "Kitchen", on: false })).ok).toBe(true);
    expect(commands).toEqual([{ path: "/api/services/light/turn_off", body: { entity_id: ["light.counter", "light.kitchen"] } }]);
    expect(house["switch.fridge"].state).toBe("on");
  });

  it("supports room-wide switching without powering a door relay", async () => {
    afterPost = () => { house["switch.desk"].state = house["switch.garage_light"].state = "on"; };
    const result = await reviewed("home_switch", { room: "everywhere", kind: "plug", on: true });
    expect(result.ok).toBe(true);
    expect(result.text).toContain("Skipped door relay Garage opener");
    expect(commands[0].body.entity_id).toEqual(["switch.fridge", "switch.desk", "switch.garage_light"]);
    expect(house["switch.opener"].state).toBe("off");
  });

  it("resolves room phrases and rejects absent names and ambiguities", async () => {
    afterPost = () => { house["light.bed"].state = "on"; };
    expect((await reviewed("home_switch", { device: "the lamp in the bedroom", on: true })).ok).toBe(true);
    for (const device of ["light.hidden", "coffee machine plug", "Christmas lights", "lamp"]) {
      expect((await homeTools.home_switch({ device, room: "Kitchen", on: false }, ctx)).ok, device).toBe(false);
    }
    expect(commands).toHaveLength(1);
    expect(commands[0].body.entity_id).toEqual(["light.bed"]);
  });

  it("reports a failed change on an accepted command without matching state", async () => {
    const result = await reviewed("home_switch", { device: "Desk plug", on: true });
    expect(result.ok).toBe(false);
    expect(result.text).toContain("off (unconfirmed)");
    expect(commands).toHaveLength(1);
    expect(pause).toHaveBeenCalledTimes(5);
  });

  it("does not execute malformed requests", async () => {
    for (const input of [{ on: false }, { device: "Desk plug", on: "false" }, { room: "Kitchen", kind: "all", on: false }]) {
      expect((await homeTools.home_switch(input, ctx)).ok).toBe(false);
    }
    expect((await homeTools.home_set({ device: "Lamp", value: Infinity }, ctx)).ok).toBe(false);
    expect((await homeTools.home_door({ device: "lock.front", action: "toggle" }, ctx)).ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("home_set", () => {
  it("checks brightness and color temperature against readback", async () => {
    afterPost = () => {
      house["light.bed"].state = "on";
      Object.assign(house["light.bed"].attributes, { brightness: 102, color_temp_kelvin: 2700 });
    };
    const input = { device: "Bedside lamp", value: 40, warmth: "warm" };
    expect((await reviewed("home_set", input)).ok).toBe(true);
    expect(commands[0]).toEqual({
      path: "/api/services/light/turn_on", body: { entity_id: ["light.bed"], brightness_pct: 40, color_temp_kelvin: 2700 },
    });
    expect((await reviewed("home_set", { ...input, warmth: "cool" })).ok).toBe(false);
  });

  it("leaves incompatible room lights alone and describes the partial result", async () => {
    house["light.kitchen"].attributes.supported_color_modes = ["onoff"];
    afterPost = () => { house["light.counter"].attributes.brightness = 51; };
    const result = await reviewed("home_set", { device: "the lights in the kitchen", value: 20 });
    expect(result.ok).toBe(false);
    expect(result.text).toContain("Skipped Kitchen lights");
    expect(result.text).toContain("Counter light (Kitchen): on, 20%");
    expect(commands[0].body.entity_id).toEqual(["light.counter"]);
  });

  it("converts out-of-range units and preserves the heating and cooling gap", async () => {
    afterPost = () => {
      house["climate.heat"].attributes.temperature = 21;
      Object.assign(house["climate.both"].attributes, { target_temp_low: 21, target_temp_high: 25 });
    };
    expect((await reviewed("home_set", { device: "the heating in the living room", value: 70 })).ok).toBe(true);
    expect((await reviewed("home_set", { device: "Air conditioner", value: 23 })).ok).toBe(true);
    expect((await homeTools.home_set({ device: "Air conditioner", value: 35 }, ctx)).ok).toBe(false);
    expect(commands).toEqual([
      { path: "/api/services/climate/set_temperature", body: { entity_id: ["climate.heat"], temperature: 21 } },
      { path: "/api/services/climate/set_temperature", body: { entity_id: ["climate.both"], target_temp_low: 21, target_temp_high: 25 } },
    ]);
  });

  it("checks cover travel and fan speed, and rejects unsupported settings", async () => {
    afterPost = () => {
      house["cover.blind"].attributes.current_position = 50;
      house["fan.kitchen"].state = "on";
      house["fan.kitchen"].attributes.percentage = 60;
    };
    expect((await reviewed("home_set", { device: "Living room blind", value: 50 })).ok).toBe(true);
    expect((await reviewed("home_set", { device: "Kitchen fan", value: 60 })).ok).toBe(true);
    expect((await homeTools.home_set({ device: "Bedroom curtains", value: 40 }, ctx)).ok).toBe(false);
    expect((await homeTools.home_set({ device: "Kitchen fan", value: 500 }, ctx)).ok).toBe(false);
    expect(commands).toEqual([
      { path: "/api/services/cover/set_cover_position", body: { entity_id: ["cover.blind"], position: 50 } },
      { path: "/api/services/fan/set_percentage", body: { entity_id: ["fan.kitchen"], percentage: 60 } },
    ]);
  });
});

describe("home_door", () => {
  it.each([
    ["garage", "open", "cover.garage", "cover/open_cover", "open"],
    ["Garage door", "close", "cover.garage", "cover/close_cover", "closed"],
    ["Front door", "unlock", "lock.front", "lock/unlock", "unlocked"],
    ["lock.front", "lock", "lock.front", "lock/lock", "locked"],
    ["Water supply", "close", "valve.main", "valve/close_valve", "closed"],
  ])("routes %s %s to the corresponding Home Assistant service", async (device, action, id, path, state) => {
    afterPost = () => { house[id].state = state; };
    const result = await reviewed("home_door", { device, action });
    expect(result.ok).toBe(true);
    expect(result.text).toContain(state);
    expect(commands).toEqual([{ path: `/api/services/${path}`, body: { entity_id: [id] } }]);
  });

  it("keeps relays and physical doors under home_door, including relays renamed to look harmless", async () => {
    add("switch.garage_remote", "North remote", "Office");
    configure(Object.keys(house).filter((id) => id !== "light.hidden"));
    house["cover.garage"].attributes.friendly_name = "Outside shade";
    for (const device of ["Garage opener", "North remote", "Outside shade", "Front door"]) {
      expect((await homeTools.home_switch({ device, on: true }, ctx)).text).toContain("home_door");
      expect((await homeTools.home_set({ device, value: 100 }, ctx)).text).toContain("home_door");
    }
    for (const device of ["Back door", "Front door", "Desk plug", "Garage openr"]) {
      expect((await homeTools.home_door({ device, action: "open" }, ctx)).ok).toBe(false);
    }
    expect(commands).toHaveLength(0);
    afterPost = () => { house["switch.opener"].state = "on"; };
    const result = await reviewed("home_door", { device: "Garage opener", action: "open" });
    expect(result.ok).toBe(false);
    expect(result.text).toContain("physical door position is unknown");
    expect(commands[0].path).toBe("/api/services/switch/turn_on");
  });

  it("never resends an accepted command while waiting for movement to finish", async () => {
    afterPost = () => { house["cover.garage"].state = "opening"; };
    const result = await reviewed("home_door", { device: "Garage door", action: "open" });
    expect(result.ok).toBe(false);
    expect(result.text).toContain("opening (unconfirmed)");
    expect(commands).toHaveLength(1);
    expect(pause).toHaveBeenCalledTimes(30);
  });
});

describe("home approvals", () => {
  const input = { device: "Front door", action: "unlock" };
  it("rejects an unstamped command or a changed action", async () => {
    await expect(homeTools.home_door(input, ctx)).rejects.toMatchObject({ status: 409 });
    const expectedStamp = await homeStamp("home_door", input, ctx);
    await expect(homeTools.home_door({ ...input, action: "lock" }, { ...ctx, expectedStamp })).rejects.toMatchObject({ status: 409 });
    expect(commands).toHaveLength(0);
  });
  it("plans without writing and rejects changed configuration or device state", async () => {
    const expectedStamp = await homeStamp("home_door", input, ctx);
    expect(expectedStamp).toMatch(/^[a-f0-9]{64}$/);
    expect(commands).toHaveLength(0);
    house["lock.front"].state = "unlocked";
    await expect(homeTools.home_door(input, { ...ctx, expectedStamp })).rejects.toMatchObject({ status: 409 });
    house["lock.front"].state = "locked";
    configure(Object.keys(house).filter(id => id !== "light.hidden"), "https://replacement.example.org");
    await expect(homeTools.home_door(input, { ...ctx, expectedStamp })).rejects.toMatchObject({ status: 409 });
    expect(fetchMock.mock.calls.every(([, init]) => init.method === "GET")).toBe(true);
    expect(commands).toHaveLength(0);
  });

  it("allows an unchanged plan and verifies the new state", async () => {
    const expectedStamp = await homeStamp("home_door", input, ctx);
    afterPost = () => { house["lock.front"].state = "unlocked"; };
    expect((await homeTools.home_door(input, { ...ctx, expectedStamp })).ok).toBe(true);
    expect(commands).toHaveLength(1);
  });

  it("aborts before accessing the home", async () => {
    await expect(homeTools.home_door(input, { ...ctx, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
