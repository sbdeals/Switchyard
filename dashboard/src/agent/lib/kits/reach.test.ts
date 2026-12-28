import type * as Http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// The router always listens on the usual port. Here it is one that a test may use.
const router = vi.hoisted(() => ({ port: 0, asked: [] as string[] }));
const secure = vi.hoisted(() => vi.fn());
vi.mock("node:https", () => ({ request: secure }));
vi.mock("node:http", async (original) => {
  const http = await original<typeof Http>();
  const lookup: Http.RequestOptions["lookup"] = (_name, _options, done) => done(Object.assign(new Error("Nobody has this name."), { code: "ENOTFOUND" }), "");
  return { ...http, request: (options: Http.RequestOptions) => { router.asked.push(String(options.hostname)); return http.request({ ...options, lookup, port: options.port === 80 ? router.port : options.port }); } };
});

import { pretendHomeAssistant, pretendPaperless, type Pretend } from "../../../../door/pretend";
import { call, Line } from "./reach";

const running: Pretend[] = [];
const keep = <T extends Pretend>(pretend: T): T => { running.push(pretend); return pretend; };
const g = globalThis as { __switchyardRouter?: unknown };
afterEach(async () => { g.__switchyardRouter = undefined; router.asked = []; await Promise.all(running.splice(0).map((one) => one.stop())); });

const near = (at: string) => ({ name: "Home Assistant", address: at, router: false });

describe("calling an app", () => {
  it("checks the kit hostname and stops on a certificate error before sending a key", async () => {
    const badCertificate = Object.assign(new Error("Certificate rejected"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
    secure.mockImplementation(() => { throw badCertificate; });
    const spot = { name: "Home Assistant", address: "https://lights.example.com", router: true };
    await expect(call(spot, "GET", "/api/")).rejects.toThrow(/verify the certificate/);
    await expect(Line.open(spot, "sample")).rejects.toThrow(/verify the certificate/);
    expect(secure).toHaveBeenCalledTimes(2);
    for (const [options] of secure.mock.calls) {
      expect(options).toMatchObject({ hostname: "dokploy-traefik", servername: "lights.example.com", rejectUnauthorized: true });
    }
    expect(router.asked).toEqual([]);
  });

  it("goes through the router with the app's own name, and tries the next door if one isn't there", async () => {
    const app = keep(await pretendHomeAssistant());
    router.port = Number(new URL(app.at).port);
    const { status, data } = await call({ name: "Home Assistant", address: "http://lights.localhost", router: true }, "GET", "/manifest.json");
    expect([status, data.name]).toEqual([200, "Home Assistant"]);
    expect(router.asked.at(-1)).toBe("127.0.0.1");
    expect(router.asked).toHaveLength(3);
  });

  it("says in one sentence that nobody answers", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(call(near("http://127.0.0.1:9"), "GET", "/")).rejects.toThrow(/^Home Assistant doesn't answer right now/);
    const slow = keep(await pretendPaperless());
    // Its first answer is a 503, as from a router that waits for the app.
    await expect(call(near(slow.at), "POST", "/api/token/")).rejects.toThrow(/doesn't answer right now/);
  });

  it("sends a file with a name in any alphabet", async () => {
    const app = keep(await pretendPaperless());
    const { data: task } = await call(near(app.at), "POST", "/api/documents/post_document/", { headers: { Authorization: "Token token-1" }, file: { field: "document", name: 'Rechnung "Müller".pdf', bytes: Buffer.from([0, 13, 10, 255]) } });
    expect(typeof task).toBe("string");
    expect(app.state.papers[0].title).toBe("Rechnung _Müller_");
  });
});

describe("Home Assistant's line", () => {
  it("asks several things at once and gets long answers in pieces", async () => {
    const devices = Array.from({ length: 700 }, (_, i) => ({ entity_id: `light.lamp_${i}`, name: `Lamp ${i} für das Büro`, room: "Office", state: "on" }));
    const app = keep(await pretendHomeAssistant({ devices }));
    app.state.users.push({ id: "me", name: "Me", username: "me", password: "x", group_ids: [], is_owner: false });
    const line = await Line.open(near(app.at), app.give("me"));
    const [who, states, rooms] = await Promise.all([line.ask("auth/current_user"), line.ask("get_states"), line.ask("config/area_registry/list")]);
    expect(who).toMatchObject({ name: "Me", is_admin: false });
    expect(states).toHaveLength(700);
    expect(states[699].attributes.friendly_name).toBe("Lamp 699 für das Büro");
    expect(rooms).toHaveLength(1);
    await expect(line.ask("config/auth/list")).rejects.toThrow(/^unauthorized/);
    line.close();
  });

  it("says that the key is not accepted, and doesn't hang when the line is cut", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const app = keep(await pretendHomeAssistant());
    await expect(Line.open(near(app.at), "wrong")).rejects.toThrow(/doesn't accept the assistant's key/);
    app.state.users.push({ id: "me", name: "Me", username: "me", password: "x", group_ids: [], is_owner: false });
    const line = await Line.open(near(app.at), app.give("me"));
    const answer = expect(line.ask("get_states")).rejects.toThrow(/doesn't answer/);
    void app.stop();
    await answer;
    const other = keep(await pretendPaperless());
    await expect(Line.open(near(other.at), "x")).rejects.toThrow(/doesn't answer/);
  });
});
