import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../dokploy", async () => (await import("./pretend-yard")).dokploy);
vi.mock("../containers", async () => (await import("./pretend-yard")).containers);
const desktop = vi.hoisted(() => ({ is: false }));
vi.mock("./machine", async () => ({ ...(await import("./pretend-yard")).machine, isDesktop: async () => desktop.is }));
vi.mock("../watch/page-check", async () => (await import("./pretend-yard")).pages);
vi.mock("../assistant/runtime", () => ({ refreshTools: async () => {} }));
// The stand-ins listen on the computer itself. For the guard, that is an address at home.
const home = vi.hoisted(() => ({ too: [] as string[] }));
vi.mock("../gateway/places", async (original) => {
  const places = await original<{ reachOf(host: string): string }>();
  return { ...places, reachOf: (host: string) => (home.too.includes(host) ? "home" : places.reachOf(host)) };
});
vi.mock("../auto-domains", async (original) => {
  const domains = await original<{ isHostIpv4(host: string): boolean }>();
  return { ...domains, isHostIpv4: (host: string) => home.too.includes(host) || domains.isHostIpv4(host) };
});

import { pretendHomeAssistant, pretendJellyfin } from "../../../../door/pretend";
import { listActivity } from "../core/activity";
import { closeDb } from "../core/db";
import { jobEnd, listJobs } from "../core/jobs";
import type { Actor } from "../core/types";
import { addressFrom, connectPart, disconnectPart, type Theirs } from "./connect";
import { installKit } from "./install";
import { reset, yard } from "./pretend-yard";
import { keepSecret, kitState, partState, readSecret, readyParts } from "./state";

const sam: Actor = { kind: "owner", name: "Sam" };
const connect = async (part: Theirs, address: string, key: string) => (await jobEnd((await connectPart(part, { address, key }, sam)).id))!;

beforeEach(async () => { vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-secret"); closeDb(); await reset(); desktop.is = false; home.too = []; });
afterEach(reset);

describe("the address that somebody pastes", () => {
  it.each([
    ["http://192.168.1.50:8123/lovelace/0", "http://192.168.1.50:8123"],
    [" 192.168.1.50 ", "http://192.168.1.50:8123"],
    ["http://192.168.1.50/", "http://192.168.1.50:8123"],
    ["http://192.168.1.50:80", "http://192.168.1.50"],
    ["homeassistant.local:8123", "http://homeassistant.local:8123"],
    ["https://sam:secret@home.example.com/?a=1#b", "https://home.example.com"],
    ["home.example.com", "https://home.example.com"],
  ])("takes %s as %s", async (words, address) => {
    expect(await addressFrom("lights", words)).toEqual({ address, call: address });
  });

  it.each([
    ["", "That isn't an address. It looks like http://192.168.1.50:8123."], ["my lamps", "That isn't an address"], ["file:///etc/passwd", "isn't an address"],
    ["http://home.example.com:8123", "everybody on the way could read your key"], ["http://dokploy:3000", "isn't an address in your network"],
    ["http://169.254.169.254/latest", "isn't an address in your network"], ["https://0.0.0.0", "isn't an address in your network"], ["http://[fd00::1]:8123", "isn't an address in your network"],
    ["http://localhost:8123", "only works on the computer itself. Use the one it has in your network"], ["http://2130706433:3000", "only works on the computer itself"], ["127.0.0.1:8123", "only works on the computer itself"],
  ])("says what is wrong with %s", async (words, why) => {
    await expect(addressFrom("lights", words)).rejects.toThrow(why);
  });

  it("finds one on the same Mac or Windows computer", async () => {
    desktop.is = true;
    expect(await addressFrom("films", "localhost:8096")).toEqual({ address: "http://localhost:8096", call: "http://host.docker.internal:8096" });
  });
});

describe("connecting", () => {
  it("makes a user with few rights with the owner's key, and forgets that key", async () => {
    const app = await pretendHomeAssistant({ devices: [{ entity_id: "light.lamp", name: "Lamp", state: "on" }, { entity_id: "light.hidden", name: "Attic", state: "on", exposed: false }] as never });
    home.too = ["127.0.0.1"];
    app.state.users.push({ id: "sam", name: "Sam", username: "sam", password: "x", group_ids: ["system-admin"], is_owner: true });
    const theirs = app.give("sam");
    expect(await connect("lights", `${app.at}/lovelace/0`, ` ${theirs}\n`)).toMatchObject({ state: "done", note: expect.stringMatching(/ is connected\. Your assistant sees 1 device there\. The key you pasted isn't needed anymore, so you can delete it\.$/) });
    expect(partState("lights")).toMatchObject({ where: "elsewhere", state: "ready", address: app.at, call: app.at });
    expect(readyParts()).toEqual(["lights"]);
    const own = readSecret("lights", "key")!;
    expect(own).not.toBe(theirs);
    expect(app.state.users.find(({ id }) => id === app.state.keys.get(own))).toMatchObject({ name: "Switchyard assistant", group_ids: ["system-users"] });
    // It isn't in our notebook, in Activity or in what the page is told.
    expect(JSON.stringify([listJobs(), listActivity({ limit: 20 }), kitState("home")])).not.toContain(theirs);
    expect(yard.boxes).toEqual([]);

    await expect(connectPart("lights", { address: app.at, key: theirs }, sam)).rejects.toThrow("is connected already. Disconnect it first.");
    await expect(installKit("home", { parts: ["lights"] }, sam)).rejects.toThrow("Disconnect that first");
    await disconnectPart("lights", sam);
    expect(app.state.keys.has(own)).toBe(false);
    expect(app.state.keys.has(theirs)).toBe(true);
    expect([partState("lights"), readSecret("lights", "key")]).toEqual([null, null]);
    expect(listActivity({ limit: 20 }).map(({ title }) => title)).toEqual(expect.arrayContaining([`Connected Home Assistant at ${app.at}`, `Disconnected Home Assistant at ${app.at}`]));
    await app.stop();
  });

  it("connects Jellyfin, and disconnects it when it is switched off", async () => {
    const app = await pretendJellyfin({ films: [{ Id: "boat", Name: "The Paper Boat" }] });
    home.too = ["127.0.0.1"];
    app.state.owned = true;
    app.state.keys.set("made-there", { user: null, device: "" });
    expect(await connect("films", app.at, "made-there")).toMatchObject({ state: "done", note: "Attic is connected. Your assistant sees 1 film there. The key you pasted isn't needed anymore, so you can delete it." });
    expect(partState("films")!.ids.me).toBe(app.state.users.find(({ Name }) => Name === "switchyard")!.Id);
    await app.stop();
    await disconnectPart("films", sam);
    expect(partState("films")).toBeNull();
  });

  it("leaves the passwords of an app that was here before, because its data may still be there", async () => {
    keepSecret("films", "owner", "its-old-password");
    keepSecret("films", "familyKey", "its-old-key");
    const app = await pretendJellyfin();
    home.too = ["127.0.0.1"];
    app.state.owned = true;
    app.state.keys.set("made-there", { user: null, device: "" });
    expect(await connect("films", app.at, "made-there")).toMatchObject({ state: "done" });
    // The other one would turn it down.
    expect(readSecret("films", "familyKey")).toBeNull();
    await disconnectPart("films", sam);
    expect([readSecret("films", "owner"), readSecret("films", "key")]).toEqual(["its-old-password", null]);
    await app.stop();
  });

  it("says which of the two is wrong, and keeps nothing", async () => {
    const [lights, films] = await Promise.all([pretendHomeAssistant(), pretendJellyfin()]);
    home.too = ["127.0.0.1"];
    expect(await connect("lights", lights.at, "wrong")).toMatchObject({ state: "failed", error: "This is a Home Assistant, but it doesn't accept the key. Copy the whole key and try again." });
    expect(await connect("lights", films.at, "some")).toMatchObject({ state: "failed", error: "Something answers at this address, but it isn't Home Assistant." });
    await lights.stop();
    expect(await connect("lights", lights.at, "some")).toMatchObject({ state: "failed", error: "Nothing answers at this address." });
    await expect(connectPart("lights", { address: lights.at, key: " " }, sam)).rejects.toThrow("Paste the key as well");
    await expect(disconnectPart("lights", sam)).rejects.toThrow("isn't connected");
    expect(kitState("home").parts).toEqual({});
    await films.stop();
  });
});
