// The program that sets up the apps of a kit, against stand-ins that answer like the real ones.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pretendHomeAssistant, pretendJellyfin, pretendPaperless, type Pretend } from "./pretend";

const PROGRAM = readFileSync(path.join(__dirname, "kit.mjs"), "utf8");

type Said = { done?: Record<string, any>; problem?: string; failed?: string; notes: string[] }; // eslint-disable-line @typescript-eslint/no-explicit-any

function run(input: object): Promise<Said> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", PROGRAM]);
    let out = "";
    let err = "";
    child.stdout.on("data", (part) => { out += part; });
    child.stderr.on("data", (part) => { err += part; });
    child.on("close", () => {
      const lines = out.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
      if (!lines.length) return reject(new Error(err));
      resolve({ ...lines.at(-1), notes: lines.flatMap(({ note }) => note ?? []) });
    });
    child.stdin.end(JSON.stringify(input));
  });
}

const running: Pretend[] = [];
const keep = <T extends Pretend>(pretend: T): T => { running.push(pretend); return pretend; };
afterEach(async () => { await Promise.all(running.splice(0).map((one) => one.stop())); });

const owner = { username: "owner", password: "first-Password-1" };

describe("Home Assistant", () => {
  const home = { location_name: "Home", time_zone: "Europe/Amsterdam", country: "NL", language: "en", currency: "EUR", unit_system: "metric" };
  const wishes = (at: string, more = {}) => ({ do: "lights", at, owner, home, proxies: ["172.16.0.0/12", "10.0.0.0/8"], ...more });

  it("gets an owner, a place on earth, a helper with few rights, and learns about the router", async () => {
    const app = keep(await pretendHomeAssistant());
    const { done, notes } = await run(wishes(app.at));
    expect(app.state.open).toEqual([]);
    expect(app.state.core).toEqual(home);
    const helper = app.state.users.find(({ username }) => username === "switchyard");
    expect(helper).toMatchObject({ name: "Switchyard assistant", group_ids: ["system-users"], is_owner: false });
    expect(app.state.keys.get(done!.key)).toBe(helper!.id);
    expect(app.state.http).toMatchObject({ use_x_forwarded_for: true, trusted_proxies: ["172.16.0.0/12", "10.0.0.0/8"], server_port: 8123 });
    expect(app.state.pending).toBeNull();
    expect(notes).toContain("Making your account");
  });

  it.each(["core_config", "integration"])("goes on where it was stopped, at %s", async (step) => {
    const app = keep(await pretendHomeAssistant());
    app.breakAt = `onboarding/${step}`;
    expect((await run(wishes(app.at))).failed).toMatch(new RegExp(`^${step}: 500`));
    const { done } = await run(wishes(app.at));
    expect(app.state.open).toEqual([]);
    expect(app.state.users.filter(({ is_owner }) => is_owner)).toHaveLength(1);
    expect(app.state.keys.has(done!.key)).toBe(true);
  });

  it("changes nothing the second time", async () => {
    const app = keep(await pretendHomeAssistant());
    const { done } = await run(wishes(app.at));
    app.state.core = { location_name: "Changed by the owner" };
    const again = await run(wishes(app.at, { key: done!.key }));
    expect(again.done).toEqual(done);
    expect(app.state.core).toEqual({ location_name: "Changed by the owner" });
    expect(app.state.restarts).toBe(1);
    expect(app.state.users).toHaveLength(2);
  });

  it("makes a new helper when the old key is gone", async () => {
    const app = keep(await pretendHomeAssistant());
    const { done } = await run(wishes(app.at));
    app.state.keys.delete(done!.key);
    const again = await run(wishes(app.at, { key: done!.key }));
    expect(again.done!.key).not.toBe(done!.key);
    expect(app.state.users.map(({ username }) => username)).toEqual(["owner", "switchyard"]);
  });

  it("doesn't take over one that belongs to somebody", async () => {
    const app = keep(await pretendHomeAssistant());
    await run(wishes(app.at));
    const { problem } = await run(wishes(app.at, { owner: { ...owner, password: "another" } }));
    expect(problem).toMatch(/already a Home Assistant here with an owner/);
  });
});

describe("a Home Assistant that is already there", () => {
  const ready = async () => {
    const app = keep(await pretendHomeAssistant());
    app.state.open = [];
    app.state.users.push({ id: "eli", name: "Eli", username: "eli", password: "x", group_ids: ["system-admin"], is_owner: true }, { id: "guest", name: "Guest", username: "guest", password: "x", group_ids: ["system-users"], is_owner: false });
    return app;
  };

  it("uses an administrator's key only to make a smaller one", async () => {
    const app = await ready();
    const key = app.give("eli");
    const { done } = await run({ do: "connectLights", at: app.at, key });
    expect(done).toMatchObject({ name: "Lake house", replaced: true });
    expect(done!.key).not.toBe(key);
    expect(app.state.users.find(({ id }) => id === app.state.keys.get(done!.key))).toMatchObject({ username: "switchyard", group_ids: ["system-users"] });
    // Connecting again leaves one helper, not two.
    expect((await run({ do: "connectLights", at: app.at, key })).done).toBeDefined();
    expect(app.state.users.filter(({ username }) => username === "switchyard")).toHaveLength(1);
  });

  it("keeps a key that has few rights already", async () => {
    const app = await ready();
    const key = app.give("guest");
    expect((await run({ do: "connectLights", at: app.at, key })).done).toEqual({ key, name: "Lake house", replaced: false });
  });

  it("says what is wrong", async () => {
    const app = await ready();
    expect((await run({ do: "connectLights", at: app.at, key: "wrong" })).problem).toMatch(/doesn't accept the key/);
    const other = keep(await pretendJellyfin());
    expect((await run({ do: "connectLights", at: other.at, key: "x" })).problem).toMatch(/isn't Home Assistant/);
    expect((await run({ do: "connectLights", at: "http://127.0.0.1:9", key: "x" })).problem).toBe("Nothing answers at this address.");
    expect((await run({ do: "connectLights", at: "http://nobody.invalid", key: "x" })).problem).toMatch(/address with numbers/);
  });
});

describe("Jellyfin", () => {
  const wishes = (at: string, more = {}) => ({ do: "films", at, owner, family: { username: "Family", password: "for-all" }, title: "Home films", language: "en", country: "NL", ...more });

  it("gets an owner, a library, a user for the televisions and a helper with few rights", async () => {
    const app = keep(await pretendJellyfin());
    const { done } = await run(wishes(app.at));
    expect(app.state).toMatchObject({ owned: true, libraries: ["Films"], info: { ServerName: "Home films", MetadataCountryCode: "NL", UICulture: "en-US" } });
    expect(app.state.users.map(({ Name, Policy }) => [Name, Policy.IsAdministrator, Policy.EnableRemoteControlOfOtherUsers])).toEqual([["owner", true, undefined], ["Family", false, false], ["switchyard", false, true]]);
    expect(app.state.keys.get(done!.key)?.user).toBe(done!.me);
    expect(app.state.keys.get(done!.familyKey)?.user).toBe(app.state.users[1].Id);
    // Nobody stays signed in with the owner's rights.
    expect([...app.state.keys.values()].map(({ device }) => device).sort()).toEqual(["switchyard-assistant", "switchyard-family"]);
  });

  it.each(["/Startup/RemoteAccess", "/Startup/Complete", "/Users/New"])("goes on where it was stopped, at %s", async (step) => {
    const app = keep(await pretendJellyfin());
    app.breakAt = step;
    expect((await run(wishes(app.at))).failed).toMatch(/500/);
    expect((await run(wishes(app.at))).done).toBeDefined();
    expect(app.state.libraries).toEqual(["Films"]);
    expect(app.state.users.map(({ Name }) => Name)).toEqual(["owner", "Family", "switchyard"]);
  });

  it("keeps what is there the second time", async () => {
    const app = keep(await pretendJellyfin());
    const { done } = await run(wishes(app.at));
    const before = app.state.users.map(({ Id }) => Id);
    const again = await run(wishes(app.at, { key: done!.key }));
    expect(again.done).toMatchObject({ key: done!.key, me: done!.me });
    expect(app.state.users.map(({ Id }) => Id)).toEqual(before);
  });

  it("works on when the family's password was changed, and says that nobody knows what was seen", async () => {
    const app = keep(await pretendJellyfin());
    const { done } = await run(wishes(app.at));
    app.state.users[1].password = "their own";
    expect((await run(wishes(app.at, { key: done!.key }))).done).toMatchObject({ key: done!.key, familyKey: null });
  });

  it("connects one that is there already, and forgets the big key", async () => {
    const app = keep(await pretendJellyfin());
    app.state.owned = true;
    app.state.keys.set("api-key", { user: null, device: "api" });
    const { done } = await run({ do: "connectFilms", at: app.at, key: "api-key" });
    expect(done).toMatchObject({ name: "Attic", replaced: true });
    expect(app.state.keys.get(done!.key)?.user).toBe(done!.me);
    expect((await run({ do: "connectFilms", at: app.at, key: "wrong" })).problem).toMatch(/doesn't accept the key/);
    expect((await run({ do: "connectFilms", at: keep(await pretendPaperless()).at, key: "x" })).problem).toMatch(/isn't Jellyfin/);
  });
});

describe("Paperless", () => {
  const wishes = (at: string, more = {}) => ({ do: "papers", at, owner: { username: "owner", password: "owner-password" }, currency: "EUR", ...more });

  it("gets fields for bills, a helper that can't delete, and opens new papers to it", async () => {
    const app = keep(await pretendPaperless());
    const { done } = await run(wishes(app.at));
    expect(app.state.lists.custom_fields).toMatchObject([{ name: "Amount", data_type: "monetary", extra_data: { default_currency: "EUR" } }, { name: "Pay by", data_type: "date" }]);
    expect(done).toMatchObject({ amount: 1, due: 2, toPay: 1 });
    const helper = app.state.users.find(({ username }) => username === "switchyard");
    expect(helper.user_permissions.filter((one: string) => /delete|share|user/.test(one))).toEqual([]);
    expect(app.state.tokens.get(done!.key)).toBe(helper.id);
    expect(app.state.lists.workflows).toMatchObject([{ actions: [{ assign_view_users: [helper.id], assign_change_users: [helper.id] }] }]);
  });

  it.each(["/api/tags", "/api/workflows"])("goes on where it was stopped, at %s", async (step) => {
    const app = keep(await pretendPaperless());
    app.breakAt = step;
    expect((await run(wishes(app.at))).failed).toMatch(/500/);
    const { done } = await run(wishes(app.at));
    expect(app.state.lists.custom_fields).toHaveLength(2);
    expect(app.state.users).toHaveLength(2);
    expect(app.state.lists.workflows).toHaveLength(1);
    expect(app.state.tokens.get(done!.key)).toBe(2);
  });

  it("changes nothing the second time, and gives no password away", async () => {
    const app = keep(await pretendPaperless());
    const first = await run(wishes(app.at));
    const { password } = app.state.users[1];
    const again = await run(wishes(app.at, { key: first.done!.key }));
    expect(again.done).toEqual(first.done);
    expect(app.state.users[1].password).toBe(password);
    expect(JSON.stringify([first, again])).not.toContain("owner-password");
  });

  it("doesn't take over one that belongs to somebody", async () => {
    const app = keep(await pretendPaperless({ password: "other" }));
    expect((await run(wishes(app.at))).problem).toMatch(/already a Paperless here/);
  });
});
