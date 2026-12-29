import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { subscribe } from "../core/live";
import { changeSettings } from "../core/settings";
import { putSecret, takeSecret } from "../core/vault";
import { cancelSignIn, forgetPlan, keepSignedIn, patience, PLACES, planModels, planWay, signIn, signOut, startSignIn, whyPlanNot } from "./plan";

const token = (inSeconds: number, more: object = {}) => `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1_000) + inSeconds, "https://api.openai.com/auth": { chatgpt_account_id: "acc-1", chatgpt_plan_type: "plus", ...more } })).toString("base64url")}.s`;
const PENDING = { status: 403, json: { error: { message: "Device authorization is pending. Please try again.", type: "invalid_request_error", param: null, code: "deviceauth_authorization_pending" } } };

/** Behaves like the real one: each paper for a renewal works once, and using an old one ends everything. */
const world = { pending: 0, tokenAnswer: null as null | { status: number; json: object }, refresh: "r1", renewals: 0, ended: false, given: 0, slow: 0, access: () => token(3_600), renewAnswer: null as null | { status: number; json: object }, models: { "99.0.0": [] as object[], "0.0.0": [] as object[] }, codeAnswer: null as null | { status: number; json: object } };
const seen: { path: string; body: string; headers: http.IncomingHttpHeaders }[] = [];
const server = http.createServer(async (req, res) => {
  let body = "";
  for await (const piece of req) body += piece;
  seen.push({ path: req.url!, body, headers: req.headers });
  const send = ({ status, json }: { status: number; json: object }) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(json, null, 2));
  if (req.url === "/api/accounts/deviceauth/usercode") return send(world.codeAnswer ?? { status: 200, json: { device_auth_id: "dev-1", user_code: "ABCD-12345", interval: "5", expires_at: new Date(Date.now() + 900_000).toISOString() } });
  if (req.url === "/api/accounts/deviceauth/token") return send(world.pending-- > 0 ? PENDING : world.tokenAnswer ?? { status: 200, json: { authorization_code: "auth-1", code_verifier: "ver-1" } });
  if (req.url === "/oauth/token") {
    const form = new URLSearchParams(body);
    if (world.slow) await new Promise((resolve) => setTimeout(resolve, world.slow));
    if (form.get("grant_type") === "authorization_code") return send({ status: 200, json: { access_token: world.access(), refresh_token: world.refresh } });
    if (world.renewAnswer) return send(world.renewAnswer);
    if (world.ended || form.get("refresh_token") !== world.refresh) { world.ended = true; return send({ status: 401, json: { error: { code: "refresh_token_reused", message: "used" } } }); }
    world.renewals += 1;
    world.refresh = `r${world.renewals + 1}`;
    return send({ status: 200, json: { access_token: world.access(), refresh_token: world.refresh } });
  }
  const version = new URL(req.url!, "http://x").searchParams.get("client_version") as "99.0.0";
  return send({ status: 200, json: { models: world.models[version] } });
});
const papers = () => JSON.parse(takeSecret("brain.chatgpt")!) as { access: string; refresh: string; ended?: boolean };
const holds = (access: string, refresh = world.refresh, at = Date.now()) => putSecret("brain.chatgpt", JSON.stringify({ access, refresh, at }));

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  Object.assign(PLACES, { signIn: at, answers: `${at}/codex` });
  patience.unit = 0.002;
});
afterAll(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => {
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "for-tests-only-0123456789abcdef");
  forgetPlan();
  Object.assign(world, { pending: 0, tokenAnswer: null, refresh: "r1", renewals: 0, ended: false, slow: 0, access: () => token(3_600), renewAnswer: null, codeAnswer: null, models: { "99.0.0": [], "0.0.0": [] } });
  seen.length = 0;
  changeSettings("assistant", { timezone: "Europe/Berlin" });
});

describe("signing in with a code", () => {
  it("shows the code, waits for the owner, and keeps the papers", async () => {
    world.pending = 3;
    const done = vi.fn(async () => {});
    expect(await startSignIn(done)).toMatchObject({ state: "waiting", code: "ABCD-12345", page: `${PLACES.signIn}/codex/device` });
    await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
    expect(signIn()).toEqual({ state: "in", plan: "Plus" });
    expect(JSON.parse(seen[0].body)).toEqual({ client_id: "app_EMoamEEZ73f0CkXaXp7hrann" });
    expect(JSON.parse(seen[1].body)).toEqual({ device_auth_id: "dev-1", user_code: "ABCD-12345" });
    expect(seen.filter(({ path }) => path.endsWith("/deviceauth/token"))).toHaveLength(4);
    const exchange = seen.at(-1)!;
    expect(exchange.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(exchange.body))).toEqual({
      grant_type: "authorization_code", code: "auth-1", redirect_uri: `${PLACES.signIn}/deviceauth/callback`, client_id: "app_EMoamEEZ73f0CkXaXp7hrann", code_verifier: "ver-1",
    });
  });

  it("says why it didn't work, and what to do", async () => {
    world.codeAnswer = { status: 429, json: {} };
    await expect(startSignIn(async () => {})).rejects.toThrow("OpenAI wants a break after so many tries. Wait a few minutes, then try again.");
    world.codeAnswer = { status: 200, json: { device_auth_id: "d", user_code: "A", interval: "5", expires_at: new Date(Date.now() + 30).toISOString() } };
    world.pending = 99;
    await startSignIn(async () => {});
    await vi.waitFor(() => expect(signIn()).toEqual({ state: "out", problem: "The code has run out. Get a new one, and type it in within 15 minutes." }));
    world.codeAnswer = null;
    world.pending = 0;
    world.tokenAnswer = { status: 403, json: { error: { code: "deviceauth_not_allowed" } } };
    await startSignIn(async () => {});
    await vi.waitFor(() => expect(signIn().problem).toMatch(/Your ChatGPT settings may not allow signing in with a code: look there under Security/));
    PLACES.signIn = PLACES.signIn.replace(/\d+$/, "9");
    await expect(startSignIn(async () => {})).rejects.toThrow("OpenAI can't be reached right now. Is this computer connected to the internet?");
    PLACES.signIn = PLACES.answers.replace("/codex", "");
  });

  it("tells the page when it is over, however it ended", async () => {
    const told = vi.fn();
    const end = subscribe((event) => { if (event.type === "settings" && event.area === "brain") told(signIn().state, signIn().problem); });
    world.tokenAnswer = { status: 403, json: { error: { code: "deviceauth_not_allowed" } } };
    await startSignIn(async () => {});
    await vi.waitFor(() => expect(told).toHaveBeenLastCalledWith("out", expect.stringContaining("look there under Security")));
    world.tokenAnswer = null;
    await startSignIn(async () => { throw new Error("no model"); });
    await vi.waitFor(() => expect(told).toHaveBeenLastCalledWith("in", "The sign-in didn't work. Try again."));
    end();
  });

  it("can be cancelled, and nothing comes of it afterwards", async () => {
    world.pending = 2;
    const done = vi.fn(async () => {});
    await startSignIn(done);
    cancelSignIn();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(done).not.toHaveBeenCalled();
    expect(signIn()).toEqual({ state: "out" });
  });

  it("can also be cancelled while OpenAI is writing the papers", async () => {
    world.slow = 40;
    const done = vi.fn(async () => {});
    await startSignIn(done);
    await vi.waitFor(() => expect(seen.at(-1)!.path).toBe("/oauth/token"));
    cancelSignIn();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(done).not.toHaveBeenCalled();
    expect(signIn()).toEqual({ state: "out" });
  });
});

describe("staying signed in", () => {
  it("says who is asking and for which account, and nothing else", async () => {
    holds(token(3_600, { chatgpt_data_residency: "eu" }));
    expect((await planWay()).headers).toEqual({
      authorization: `Bearer ${papers().access}`, originator: "switchyard", "user-agent": "Switchyard/dev", "chatgpt-account-id": "acc-1", "x-openai-internal-codex-residency": "eu",
    });
    expect(world.renewals).toBe(0);
  });

  it("renews once, however many ask at the same time", async () => {
    holds(token(60));
    world.slow = 20;
    const ways = await Promise.all([planWay(), planWay(), planWay()]);
    expect(world.renewals).toBe(1);
    expect(new Set(ways.map(({ papers: one }) => one)).size).toBe(1);
    expect(papers().refresh).toBe("r2");
    expect(world.ended).toBe(false);
  });

  it("renews when OpenAI turns the papers down, but not when somebody has done that already", async () => {
    const old = token(3_600, { x: 1 });
    holds(old);
    const first = await planWay(old);
    expect(world.renewals).toBe(1);
    expect((await planWay(old)).papers).toBe(first.papers);
    expect(world.renewals).toBe(1);
  });

  it("goes on with papers that are still good while OpenAI can't renew them", async () => {
    const old = token(120);
    holds(old);
    for (const status of [429, 500]) {
      world.renewAnswer = { status, json: {} };
      expect((await planWay()).papers).toBe(old);
    }
    holds(token(-5));
    await expect(planWay()).rejects.toThrow("OpenAI can't renew your sign-in right now. Try again in a few minutes.");
    expect(signIn().state).toBe("in");
  });

  it("says that it has ended when it has, also after a restart, until the owner signs in again", async () => {
    holds(token(-5), "an old one");
    await expect(planWay()).rejects.toThrow("Your ChatGPT sign-in has ended. Sign in again under Brain.");
    expect(signIn()).toEqual({ state: "ended", plan: "Plus", problem: "Your ChatGPT sign-in has ended. Sign in again under Brain." });
    const calls = seen.length;
    await expect(planWay()).rejects.toThrow(/has ended/);
    expect(seen.length).toBe(calls);
    world.ended = false;
    await startSignIn(async () => {});
    await vi.waitFor(() => expect(signIn().state).toBe("in"));
  });

  it("doesn't run out because nobody used it for weeks", async () => {
    holds(token(30 * 86_400), "r1", Date.now() - 6 * 86_400_000);
    await keepSignedIn();
    expect(world.renewals).toBe(0);
    holds(token(30 * 86_400), "r1", Date.now() - 8 * 86_400_000);
    await keepSignedIn();
    expect(world.renewals).toBe(1);
  });

  it("forgets everything when the owner signs out", async () => {
    holds(token(3_600));
    signOut();
    expect(signIn()).toEqual({ state: "out" });
    await expect(planWay()).rejects.toThrow("You aren't signed in to ChatGPT. Sign in under Brain.");
  });

  it("stays signed out when the papers are just being renewed", async () => {
    for (const renewAnswer of [null, { status: 401, json: {} }]) {
      Object.assign(world, { slow: 40, renewAnswer, refresh: "r1" });
      holds(token(60));
      const asked = planWay();
      signOut();
      await expect(asked).rejects.toThrow("You aren't signed in to ChatGPT. Sign in under Brain.");
      expect(signIn()).toEqual({ state: "out" });
    }
  });

  it("keeps the papers of a new sign-in when the old ones are just being renewed", async () => {
    world.slow = 40;
    holds(token(60));
    const asked = planWay();
    const mine = token(3_600, { chatgpt_plan_type: "pro" });
    holds(mine, "r-new");
    expect((await asked).papers).toBe(mine);
    expect(papers()).toMatchObject({ access: mine, refresh: "r-new" });
  });
});

describe("what the plan offers", () => {
  it("lists its models, the one OpenAI suggests first", async () => {
    holds(token(3_600));
    world.models["99.0.0"] = [
      { slug: "gpt-6-luna", display_name: "gpt-6-luna", context_window: 272_000, priority: 9 }, { slug: "gpt-secret", visibility: "hide", priority: 0 },
      { slug: "gpt-6.2-sol", display_name: "gpt-6.2-sol", context_window: 272_000, priority: 1, input_modalities: ["text", "image"] }, { slug: "gpt-9", display_name: "GPT-9", description: "New.", priority: 2, input_modalities: ["text"] },
    ];
    expect(await planModels()).toEqual([
      expect.objectContaining({ id: "gpt-6.2-sol", name: "GPT-6.2 Sol", contextLength: 272_000, vision: true, recommended: true, price: null }),
      expect.objectContaining({ id: "gpt-9", name: "GPT-9", line: "New.", vision: false }),
      expect.objectContaining({ id: "gpt-6-luna", name: "GPT-6 Luna" }),
    ]);
  });

  it("asks a second way when the first list is empty, and says so when there is nothing", async () => {
    holds(token(3_600));
    world.models["0.0.0"] = [{ slug: "gpt-6-sol" }];
    expect((await planModels()).map(({ id }) => id)).toEqual(["gpt-6-sol"]);
    world.models["0.0.0"] = [];
    await expect(planModels()).rejects.toThrow(/It has to be a paid one/);
  });
});

describe("why the plan says no", () => {
  it("says when it goes on", () => {
    vi.useFakeTimers({ now: new Date("2026-12-26T10:00:00Z") });
    const limit = (at: string) => whyPlanNot(429, JSON.stringify({ error: { type: "usage_limit_reached", plan_type: "plus", resets_at: Date.parse(at) / 1_000 } })).text;
    expect(limit("2026-12-26T14:40:00Z")).toBe("The part of your ChatGPT plan that is meant for this is used up for now. It is free again at 15:40. Until then, another brain can answer.");
    expect(limit("2026-12-27T08:05:00Z")).toMatch(/It is free again tomorrow at 9:05\./);
    expect(limit("2026-12-30T08:05:00Z")).toMatch(/It is free again on Wednesday at 9:05\./);
    vi.useRealTimers();
    expect(whyPlanNot(429, JSON.stringify({ error: { type: "usage_not_included" } })).text).toMatch(/doesn't include this/);
    expect(whyPlanNot(503, "").text).toBe("ChatGPT has too much to do right now. Try again in a minute.");
  });
});
