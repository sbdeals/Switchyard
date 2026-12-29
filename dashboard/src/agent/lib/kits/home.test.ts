import type * as Http from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const router = vi.hoisted(() => ({ port: 0 }));
vi.mock("node:http", async (original) => {
  const http = await original<typeof Http>();
  return { ...http, request: (options: Http.RequestOptions) => http.request({ ...options, ...(options.port === 80 && { hostname: "127.0.0.1", port: router.port }) }) };
});
vi.mock("../dokploy", () => ({ ENGINES: ["postgres"], withSystemSession: (work: () => unknown) => work(), loadWorkspace: async () => ({ services: [], projects: [] }) }));

import { pretendHomeAssistant } from "../../../../door/pretend";
import { listApprovals } from "../core/approvals";
import { closeDb } from "../core/db";
import { changeSettings } from "../core/settings";
import type { Actor } from "../core/types";
import { answerApproval, callTool } from "../gateway/run";
import "../gateway/tools";
import { changePart, keepSecret } from "./state";

const friday: Actor = { kind: "assistant", name: "Friday", conversationId: "talk_1" };
const HOUSE = [
  { entity_id: "light.bed", name: "Bedside lamp", room: "Bedroom", state: "off", attributes: { supported_color_modes: ["color_temp"], min_color_temp_kelvin: 2202, max_color_temp_kelvin: 6535 } },
  { entity_id: "light.living", name: "Living room lamp", room: "Living Room", state: "on", attributes: { brightness: 255, supported_color_modes: ["brightness"] } },
  { entity_id: "light.kitchen_1", name: "Kitchen lights", room: "Kitchen", state: "on", attributes: { brightness: 102 } },
  { entity_id: "light.kitchen_2", name: "Counter light", room: "Kitchen", state: "on" },
  { entity_id: "light.secret", name: "Diary lamp", room: "Kitchen", state: "on", exposed: false },
  { entity_id: "switch.desk", name: "Desk plug", room: "Office", state: "on" },
  { entity_id: "switch.opener", name: "Garage opener", room: "Office", state: "off" },
  { entity_id: "switch.garage_light", name: "Garage light", room: "Outside", state: "off" },
  { entity_id: "switch.terrace", name: "Outdoor plug", room: "Outside", state: "off" },
  { entity_id: "fan.kitchen", name: "Kitchen fan", room: "Kitchen", state: "off", attributes: { percentage: 0 } },
  { entity_id: "climate.heat", name: "Thermostat", room: "Living Room", state: "heat", attributes: { temperature: 20, current_temperature: 19.5, min_temp: 7, max_temp: 35 } },
  { entity_id: "climate.both", name: "Air conditioner", room: "Bedroom", state: "heat_cool", attributes: { temperature: null, target_temp_low: 20, target_temp_high: 24, current_temperature: 22, min_temp: 7, max_temp: 35 } },
  { entity_id: "cover.blind", name: "Living room blind", room: "Living Room", state: "open", attributes: { current_position: 70, supported_features: 15 } },
  { entity_id: "cover.curtain", name: "Bedroom curtains", room: "Bedroom", state: "open", attributes: { supported_features: 3 } },
  { entity_id: "cover.garage", name: "Garage door", room: "Outside", state: "closed", attributes: { device_class: "garage", supported_features: 3 } },
  { entity_id: "lock.front", name: "Front door", room: "Hall", state: "locked" },
  { entity_id: "sensor.out", name: "Outside temperature", room: "Outside", state: "7.3", attributes: { unit_of_measurement: "°C" } },
  { entity_id: "binary_sensor.yard", name: "Backyard movement", room: "Outside", state: "on", attributes: { device_class: "motion" } },
  { entity_id: "light.lost", name: "Attic lamp", state: "unavailable" },
  { entity_id: "todo.shopping_list", name: "Shopping list", state: "0" },
];

let app: Awaited<ReturnType<typeof pretendHomeAssistant>>;
const now = (id: string) => app.state.devices.find(({ entity_id }) => entity_id === id)!;
beforeEach(async () => {
  closeDb();
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-secret");
  app = await pretendHomeAssistant({ devices: structuredClone(HOUSE) });
  router.port = Number(new URL(app.at).port);
  app.state.users.push({ id: "me", name: "Switchyard assistant", username: "switchyard", password: "x", group_ids: [], is_owner: false });
  changePart("lights", { where: "here", state: "ready", ids: {}, composeId: "c1", appName: "lights-x1", domain: { host: "lights.localhost", https: false, certificateType: "none" }, folders: [], screens: null });
  keepSecret("lights", "key", app.give("me"));
});
afterEach(() => app.stop());

const call = async (name: string, input: object = {}) => callTool(name, input, { actor: friday, waitMs: 5 });
/** What it asks for, and what comes of the owner's yes. */
async function agreed(name: string, input: object) {
  const answer = callTool(name, input, { actor: friday, waitMs: 5_000 });
  await vi.waitFor(() => expect(listApprovals("waiting")).toHaveLength(1));
  const [asked] = listApprovals("waiting");
  expect(app.state.services).toEqual([]);
  answerApproval(asked.id, "approved", "Sam");
  return { plan: asked.plan, ...(await answer) };
}

describe("looking at the home", () => {
  it("lists by room what is open to assistants, and what it is doing", async () => {
    const { ok, text } = await call("home_devices");
    expect(ok).toBe(true);
    for (const line of [
      "Bedroom: Bedside lamp (lamp) off", "Kitchen: Kitchen lights (lamp) on, 40%", "Kitchen: Counter light (lamp) on", "Living Room: Thermostat (heating) on (heat), it is 19.5 degrees, set to 20 degrees",
      "Bedroom: Air conditioner (heating) on (heat and cool), it is 22 degrees, set to 20 to 24 degrees", "Living Room: Living room blind (blind) 70% open", "Outside: Garage door (door, always asks the owner) closed",
      "Office: Garage opener (plug, always asks the owner) off", "Outside: Garage light (plug) off", "Outside: Outdoor plug (plug) off", "Hall: Front door (lock, always asks the owner) locked", "Outside: Outside temperature (sensor) 7.3 °C", "Outside: Backyard movement (sensor) movement", "No room: Attic lamp (lamp) doesn't answer",
    ]) expect(text).toContain(line);
    expect(text).not.toMatch(/Diary lamp|Shopping list/);
  });

  it("finds a room and a word, however they are written, and says what there is", async () => {
    const kitchen = (await call("home_devices", { room: "the kitchn" })).text;
    expect(kitchen).toContain("Kitchen fan");
    expect(kitchen).not.toContain("Bedside");
    expect((await call("home_devices", { search: "lamps" })).text).not.toContain("Thermostat");
    expect((await call("home_devices", { search: "temprature" })).text).toContain("Outside temperature");
    expect((await call("home_devices", { room: "attic" })).text).toContain('There is no room "attic". There is: Bedroom, Hall, Kitchen, Living Room, Office, Outside.');
  });
});

describe("turning things on and off", () => {
  it("does one device at once, and says how it is afterwards", async () => {
    const { text } = await call("home_switch", { device: "the lamp in the bedroom", on: true });
    expect(text).toMatch(/^DONE\. This is how it is now:/);
    expect(text).toContain("Bedside lamp: on");
    expect(app.state.services).toEqual([{ action: "light/turn_on", data: { entity_id: ["light.bed"] } }]);
    expect(listApprovals("waiting")).toEqual([]);
  });

  it("means the lamps when somebody names only a room, and never the ones that are hidden", async () => {
    await call("home_switch", { room: "Kitchen", on: false });
    expect(app.state.services).toEqual([{ action: "light/turn_off", data: { entity_id: ["light.kitchen_2", "light.kitchen_1"] } }]);
    expect(now("light.secret").state).toBe("on");
    expect(now("fan.kitchen").state).toBe("off");
  });

  it("does the whole home without touching what belongs to a door, and says what didn't answer", async () => {
    const { ok, text } = await call("home_switch", { room: "everywhere", kind: "plug", on: true });
    expect(ok).toBe(true);
    expect(text).toContain("Left alone, because it belongs to a door: Garage opener.");
    expect(now("switch.opener").state).toBe("off");
    const lamps = await call("home_switch", { room: "the whole house", on: false });
    expect(lamps.ok).toBe(true);
    expect([now("light.living").state, now("light.bed").state]).toEqual(["off", "off"]);
  });

  it("doesn't believe a yes that did nothing", async () => {
    app.state.stubborn = true;
    const { ok, text } = await call("home_switch", { device: "Desk plug", on: false });
    expect(ok).toBe(false);
    expect(text).toMatch(/^NOT DONE\. Home Assistant took the order, but this is how it is now:/);
    expect(text).toContain("Desk plug: on");
  }, 15_000);

  it("knows what people call things: the lights of a room, the heating", async () => {
    expect((await call("home_set", { device: "Living Room Lights", value: 30 })).text).toContain("Living room lamp: on, 30%");
    expect((await call("home_set", { device: "the lights in the kitchen", value: 20 })).text).toMatch(/Kitchen lights: on, 20%/);
    expect((await call("home_switch", { device: "all the lamps in the kitchen", on: false })).ok).toBe(true);
    expect([now("light.kitchen_1").state, now("light.kitchen_2").state, now("light.secret").state, now("fan.kitchen").state]).toEqual(["off", "off", "on", "off"]);
    expect((await call("home_set", { device: "the heating in the living room", value: 21 })).text).toContain("Thermostat: on (heat)");
    // Two of them, in two rooms: which one?
    expect((await call("home_set", { device: "heating", value: 21 })).text).toMatch(/Several fit "heating": Air conditioner \(Bedroom\) or Thermostat \(Living Room\)\. Ask/);
    app.state.devices.splice(app.state.devices.findIndex(({ entity_id }) => entity_id === "climate.both"), 1);
    expect((await call("home_set", { device: "heating", value: 22 })).text).toContain("set to 22 degrees");
  });

  it("sets all lamps of a room, and says which one can't follow", async () => {
    app.state.devices.push({ entity_id: "light.floor", name: "Floor lamp", room: "Living Room", state: "off", attributes: { supported_color_modes: ["brightness"] } }, { entity_id: "light.star", name: "Paper star", room: "Living Room", state: "on", attributes: { supported_color_modes: ["onoff"] } });
    const { text } = await call("home_set", { device: "the lights in the living room", value: 30 });
    expect(text).toContain("Living room lamp: on, 30%");
    expect(text).toContain("Floor lamp: on, 30%");
    expect(text).toMatch(/^DONE\. Paper star can't do that and stays as it is: say so\. This is how it is now:/);
    expect(app.state.services.flatMap(({ data }) => data.entity_id)).not.toContain("light.star");
    // The words are those of the lamps that do turn warm.
    expect((await call("home_set", { device: "the lights in the living room", value: 30, warmth: "warm" })).summary).toMatch(/to 30%/);
    expect((await call("home_set", { device: "the light in the living room", value: 30 })).text).toMatch(/Several fit .+Ask which one they mean/);
    // A door stays a door, whatever it is called.
    expect((await call("home_switch", { device: "the plugs in the office", on: true })).text).not.toContain("Garage opener: on");
  });

  it("doesn't take another device because it is of the same kind in the same room", async () => {
    app.state.devices.push({ entity_id: "switch.fridge", name: "Fridge", room: "Kitchen", state: "on" }, { entity_id: "switch.tv", name: "TV plug", room: "Hall", state: "on" });
    expect((await call("home_switch", { device: "coffee machine plug", room: "Kitchen", on: false })).text).toMatch(/There is no "coffee machine plug" in Kitchen/);
    expect((await call("home_switch", { device: "the coffee machine plug in the kitchen", on: false })).text).toContain('There is no "the coffee machine plug in the kitchen"');
    expect((await call("home_switch", { device: "Christmas lights", room: "Kitchen", on: true })).text).toContain('There is no "Christmas lights"');
    expect((await call("home_switch", { device: "PC plug", on: false })).text).toContain('There is no "PC plug"');
    expect((await call("home_door", { device: "back door", action: "unlock" })).text).toContain('There is no "back door"');
    expect(app.state.services).toEqual([]);
    expect((await call("home_switch", { device: "the plug in the kitchen", on: false })).text).toContain("Fridge: off");
  });

  it("takes only those that were named, and not the whole room", async () => {
    const lamp = (id: string, name: string) => ({ entity_id: `light.${id}`, name, room: "Hall", state: "off", attributes: { supported_color_modes: ["brightness"] } });
    app.state.devices.push(lamp("left", "Mirror lamp left"), lamp("right", "Mirror lamp right"), lamp("ceiling", "Ceiling lamp"), lamp("night", "Night light baby"));
    expect((await call("home_switch", { device: "the mirror lamps in the hall", on: true })).ok).toBe(true);
    expect(["left", "right", "ceiling", "night"].map((id) => now(`light.${id}`).state)).toEqual(["on", "on", "off", "off"]);
    expect((await call("home_set", { device: "the mirror lights in the hall", value: 40 })).text).toContain("Mirror lamp left: on, 40%");
    expect((await call("home_switch", { device: "mirror lamps", room: "Hall", on: false })).ok).toBe(true);
    expect(["left", "right", "ceiling", "night"].map((id) => now(`light.${id}`).state)).toEqual(["off", "off", "off", "off"]);
    expect((await call("home_switch", { device: "all lights", room: "hall", on: true })).ok).toBe(true);
    expect(["left", "right", "ceiling", "night"].map((id) => now(`light.${id}`).state)).toEqual(["on", "on", "on", "on"]);
  });

  it("asks back when two fit, and says what there is when nothing does", async () => {
    app.state.devices.push({ entity_id: "light.a", name: "Reading lamp", room: "Office", state: "off" }, { entity_id: "light.b", name: "Reading lamp", room: "Hall", state: "off" });
    expect((await call("home_switch", { device: "reading lamp", on: true })).text).toMatch(/Several fit "reading lamp": Reading lamp \(Hall\) or Reading lamp \(Office\)\. Ask which one they mean\./);
    expect((await call("home_switch", { device: "reading lamp", room: "office", on: true })).text).toContain("DONE");
    expect((await call("home_switch", { device: "jukebox", on: true })).text).toContain('There is no "jukebox" among the devices that are open to you. There is: ');
    expect((await call("home_switch", { on: true })).text).toContain("Say which device or which room");
    expect((await call("home_switch", { device: "front door", on: true })).text).toContain("Use home_door for it");
    expect((await call("home_switch", { device: "Bedroom curtains", on: true })).text).toContain("Use home_set for it");
    expect(app.state.services).toHaveLength(1);
  });

  it("asks first for a plug that opens a garage, whatever the owner chose", async () => {
    changeSettings("assistant", { care: "final" });
    const { plan, text } = await agreed("home_switch", { device: "garage opener", on: true });
    expect(plan).toMatchObject({ title: "Turn on Garage opener", final: true, why: "By its name, Garage opener belongs to a door. Those never move without you." });
    expect(text).toContain("DONE");
  });
});

describe("setting things", () => {
  it("sets lamps, with a warmth that the lamp has", async () => {
    expect((await call("home_set", { device: "Bedside lamp", value: 40, warmth: "warm" })).text).toContain("Bedside lamp: on, 40%");
    expect(app.state.services[0]).toEqual({ action: "light/turn_on", data: { entity_id: ["light.bed"], brightness_pct: 40, color_temp_kelvin: 2700 } });
    expect((await call("home_set", { device: "Bedside lamp", value: 0 })).text).toContain("Bedside lamp: off");
    expect((await call("home_set", { device: "Living room lamp", warmth: "cool" })).text).toContain("can't change how warm its light is");
    expect(await call("home_set", { device: "Living room lamp", value: 30, warmth: "warm" })).toMatchObject({ ok: true, summary: "Set Living room lamp to 30%, its light has only one color" });
    expect((await call("home_set", { device: "Bedside lamp", value: 400 })).text).toContain("from 0 to 100, not 400");
    expect((await call("home_set", { device: "Bedside lamp" })).text).toContain("Say what to set Bedside lamp to");
  });

  it("sets the heating within its limits, also one that heats and cools", async () => {
    expect((await call("home_set", { device: "thermostat", value: 20.5 })).text).toContain("set to 20.5 degrees");
    expect((await call("home_set", { device: "thermostat", value: 210 })).text).toContain("Thermostat takes 7 to 35 degrees, not 210.");
    // An owner, or an AI, that counts the other way.
    expect(await call("home_set", { device: "thermostat", value: 70 })).toMatchObject({ ok: true, summary: "Set Thermostat to 21 degrees (70 Fahrenheit)" });
    now("climate.heat").attributes = { temperature: 68, current_temperature: 67, min_temp: 45, max_temp: 95 };
    expect(await call("home_set", { device: "thermostat", value: 22 })).toMatchObject({ ok: true, summary: "Set Thermostat to 72 degrees (22 Celsius)" });
    now("climate.heat").attributes = { temperature: 20, current_temperature: 19.5, min_temp: 7, max_temp: 35 };
    await call("home_set", { device: "air conditioner", value: 23 });
    expect(app.state.services.at(-1)).toEqual({ action: "climate/set_temperature", data: { entity_id: ["climate.both"], target_temp_low: 21, target_temp_high: 25 } });
  });

  it("moves blinds and fans, and never a door", async () => {
    expect((await call("home_set", { device: "living room blind", value: 50 })).text).toContain("Living room blind: 50% open");
    expect((await call("home_set", { device: "bedroom curtains", value: 50 })).text).toContain("can't stop halfway");
    expect((await call("home_set", { device: "bedroom curtains", value: 0 })).text).toContain("Bedroom curtains: closed");
    expect((await call("home_set", { device: "kitchen fan", value: 60 })).text).toContain("Kitchen fan: on, 60%");
    const before = app.state.services.length;
    expect((await call("home_set", { device: "garage door", value: 100 })).text).toContain("Garage door is a door or a lock. Use home_door for it.");
    expect((await call("home_set", { device: "Desk plug", value: 100 })).text).toContain("has nothing to set");
    expect(app.state.services).toHaveLength(before);
  });
});

describe("doors", () => {
  it.each([["garage", "open", "Open Garage door (Outside)", "Garage door: open"], ["front door", "unlock", "Unlock Front door (Hall)", "Front door: unlocked"], ["garage door", "close", "Close Garage door (Outside)", "Garage door: closed"], ["front door", "lock", "Lock Front door (Hall)", "Front door: locked"]])(
    "always asks: %s, %s", async (device, action, title, after) => {
      changeSettings("assistant", { care: "final" });
      const { plan, text } = await agreed("home_door", { device, action });
      expect(plan).toMatchObject({ title, final: true, why: "Doors never move without you." });
      expect(text).toContain(after);
    });

  it("waits until it is really open, and says when it still moves", async () => {
    app.state.moving = 2;
    expect((await agreed("home_door", { device: "garage", action: "open" })).text).toContain("Garage door: open");
  });

  it("does nothing without an answer, and says what it can't do", async () => {
    expect((await call("home_door", { device: "garage", action: "open" })).text).toMatch(/^NOT DONE YET\. This waits for the owner's OK/);
    expect(app.state.services).toEqual([]);
    expect((await call("home_door", { device: "front door", action: "open" })).text).toContain("Front door can't do that. It can: lock or unlock.");
    expect((await call("home_door", { device: "garage opener", action: "open" })).text).toContain("Use home_switch for it: the owner is asked there, too.");
  });
});
