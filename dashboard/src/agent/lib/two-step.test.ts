import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The browser: what the server set, with where it is sent back to. */
const jar = vi.hoisted(() => new Map<string, { value: string; options: Record<string, unknown> }>());
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => jar.get(name),
    set: (name: string, value: string, options: Record<string, unknown>) => { if (options.maxAge === 0) jar.delete(name); else jar.set(name, { value, options }); },
  }),
  headers: async () => new Headers(),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw Object.assign(new Error(`to ${to}`), { digest: `NEXT_REDIRECT;replace;${to};307;` }); },
  unstable_rethrow: () => undefined,
}));
vi.mock("./docker", () => ({ listRuntimeStates: vi.fn() }));

const EMAIL = "owner@example.test";
const PASSWORD = "Right-Password-1";
const CODE = "123456";
const SPARE = ["aB3dE-fG4hI", "zY9xW-vU8tS"];

/** What Dokploy knows, and does with codes: five tries for each password, ten in a row for the account. */
let on: boolean;
let role: string;
let spare: string[];
let sessions: Set<string>;
let trusted: Set<string>;
let waiting: Map<string, number>;
let failed: number;
let locked: boolean;
let keys: Set<string>;
let keysCanBeMade: boolean;
let limited: number;
let stored: string | null;
let asked: { path: string; body: Record<string, unknown>; cookie: string }[];
let count = 0;

function pretend(url: string, init: RequestInit = {}): Response {
  const path = new URL(url).pathname.replace("/api/", "");
  const headers = new Headers(init.headers);
  const cookie = headers.get("cookie") ?? "";
  const body = (init.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown>;
  asked.push({ path, body, cookie });
  const signedIn = [...sessions].find((session) => cookie.includes(session));
  const say = (status: number, answer: unknown, ...set: string[]) => new Response(JSON.stringify(answer), { status, headers: set.length ? { "set-cookie": set.map((c) => `${c}; Path=/; HttpOnly`).join(", ") } : {} });
  const bad = (status: number, code: string) => say(status, { code });
  const newSession = () => { const session = `better-auth.session_token=session-${++count}`; sessions.add(session); return session; };
  const trust = () => { const cookie = `better-auth.trust_device=trust-${++count}`; trusted.add(cookie); return cookie; };

  if (path === "project.all") return signedIn || keys.has(headers.get("x-api-key") ?? "") ? say(200, []) : bad(401, "UNAUTHORIZED");
  if (path === "user.get") {
    return signedIn || keys.has(headers.get("x-api-key") ?? "") ? say(200, { role, organizationId: "org", user: { email: EMAIL, twoFactorEnabled: on } }) : say(401, { message: "Unauthorized" });
  }
  if (path === "user.createApiKey") {
    const key = `key-${++count}`;
    if (keysCanBeMade) keys.add(key);
    return say(200, { key });
  }
  if (path.startsWith("auth/") && limited > 0) { limited--; return new Response("{}", { status: 429, headers: { "x-retry-after": "0" } }); }
  if (path === "auth/sign-in/email") {
    if (body.password !== PASSWORD) return bad(401, "INVALID_EMAIL_OR_PASSWORD");
    if (!on) return say(200, {}, newSession());
    const known = [...trusted].find((item) => cookie.includes(item));
    if (known) { trusted.delete(known); return say(200, {}, newSession(), trust()); }
    const pending = `better-auth.two_factor=waiting-${++count}`;
    waiting.set(pending, 0);
    return say(200, { twoFactorRedirect: true }, "better-auth.session_token=", pending);
  }
  if (path === "auth/two-factor/verify-totp" || path === "auth/two-factor/verify-backup-code") {
    const isSpare = path.endsWith("backup-code");
    const right = isSpare ? spare.includes(String(body.code)) : body.code === CODE;
    if (signedIn) {
      if (!right) return bad(401, isSpare ? "INVALID_BACKUP_CODE" : "INVALID_CODE");
      if (isSpare) spare = spare.filter((code) => code !== body.code);
      if (on) return say(200, {});
      on = true; sessions.delete(signedIn);
      return say(200, {}, newSession());
    }
    const pending = [...waiting.keys()].find((item) => cookie.includes(item));
    if (!pending) return bad(401, "INVALID_TWO_FACTOR_COOKIE");
    if (locked) return bad(429, "ACCOUNT_TEMPORARILY_LOCKED");
    if (waiting.get(pending)! >= 5) { waiting.delete(pending); return bad(400, "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE"); }
    if (!right) {
      waiting.set(pending, waiting.get(pending)! + 1);
      if (++failed >= 10) locked = true;
      return bad(401, isSpare ? "INVALID_BACKUP_CODE" : "INVALID_CODE");
    }
    if (isSpare) spare = spare.filter((code) => code !== body.code);
    failed = 0; waiting.delete(pending);
    return say(200, {}, newSession(), "better-auth.two_factor=", ...(body.trustDevice ? [trust()] : []));
  }
  if (!signedIn) return bad(401, "UNAUTHORIZED");
  if (path === "auth/revoke-other-sessions") { sessions = new Set([signedIn]); return say(200, { status: true }); }
  if (path === "auth/sign-out") { sessions.delete(signedIn); return say(200, { success: true }); }
  if (body.password !== PASSWORD) return bad(400, "INVALID_PASSWORD");
  if (path === "auth/two-factor/get-totp-uri") return say(200, { totpURI: "otpauth://totp/x" });
  if (path === "auth/two-factor/enable") return say(200, { totpURI: `otpauth://totp/${body.issuer}:owner%40example.test?secret=JBSWY3DPEHPK3PXP&issuer=${body.issuer}&digits=6&period=30`, backupCodes: spare });
  if (path === "auth/two-factor/generate-backup-codes") { spare = ["nEw11-cOdE1", "nEw22-cOdE2"]; return say(200, { status: true, backupCodes: spare }); }
  if (path === "auth/two-factor/disable") { on = false; sessions.delete(signedIn); return say(200, { status: true }, newSession()); }
  throw new Error(`Unexpected: ${path}`);
}

let login: typeof import("@/app/login/actions");
let settings: typeof import("@/app/api/agent/sign-in/route");
let spareCodes: typeof import("@/app/api/agent/sign-in/spare-codes/route");
let others: typeof import("@/app/api/agent/sign-in/others/route");
let session: typeof import("./session");
let twoStep: typeof import("./two-step");

beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-secret");
  vi.stubEnv("DOKPLOY_URL", "http://dokploy.test");
  vi.stubEnv("DOKPLOY_EMAIL", EMAIL);
  vi.stubEnv("DOKPLOY_PASSWORD", PASSWORD);
  jar.clear();
  on = false; role = "owner"; spare = [...SPARE]; sessions = new Set(); trusted = new Set(); waiting = new Map(); failed = 0; locked = false;
  keys = new Set(); keysCanBeMade = true; limited = 0; stored = null; asked = [];
  delete (globalThis as { __switchyardWrongCodes?: unknown }).__switchyardWrongCodes;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => pretend(url, init)));
  const dokploy = await import("./dokploy");
  dokploy.setSystemKeyStore({ read: () => stored, write: (key) => { stored = key; }, clear: () => { stored = null; } });
  (await import("./core/db")).closeDb();
  login = await import("@/app/login/actions");
  settings = await import("@/app/api/agent/sign-in/route");
  spareCodes = await import("@/app/api/agent/sign-in/spare-codes/route");
  others = await import("@/app/api/agent/sign-in/others/route");
  session = await import("./session");
  twoStep = await import("./two-step");
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

/** What the sign-in page answers, or where it goes. */
async function submit(fields: Record<string, string>): Promise<{ error?: string; codeFor?: string; trust?: boolean; to?: string }> {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  try {
    return await login.loginAction({}, form);
  } catch (error) {
    const to = /NEXT_REDIRECT;replace;([^;]+)/.exec((error as { digest?: string }).digest ?? "")?.[1];
    if (!to) throw error;
    return { to };
  }
}
const password = (extra: Record<string, string> = {}) => submit({ email: EMAIL, password: PASSWORD, ...extra });
const code = (typed: string, extra: Record<string, string> = {}) => submit({ code: typed, ...extra });
const isIn = () => session.openSession(jar.get("switchyard_session")?.value) !== null;
const asksForCode = () => twoStep.openWaiting(jar.get("switchyard_code")?.value) !== null;

describe("signing in with a code", () => {
  beforeEach(() => { on = true; });

  it("goes from the password to the code to where the person wanted to go", async () => {
    expect(await password({ next: "/agent/settings" })).toEqual({ codeFor: EMAIL });
    expect(isIn()).toBe(false);
    expect(twoStep.openWaiting(jar.get("switchyard_code")?.value)).toMatchObject({ email: EMAIL });
    expect(await code(CODE, { next: "/agent/settings" })).toEqual({ to: "/agent/settings" });
    expect(isIn()).toBe(true);
    expect(asksForCode()).toBe(false);
    expect(jar.has("switchyard_trusted")).toBe(false);
  });

  it.each(["123 456", " 123456\n", "123-456"])("takes a code the way it is pasted: %j", async (typed) => {
    await password();
    expect(await code(typed)).toEqual({ to: "/" });
  });

  it.each(["aB3dE-fG4hI", "aB3dEfG4hI", " aB3dE – fG4hI "])("takes a spare code in the same field: %j, and only once", async (typed) => {
    await password();
    expect(await code(typed)).toEqual({ to: "/" });
    await password();
    expect((await code(typed)).error).toBe("That spare code isn't right, or it was used before. You have 4 tries left.");
  });

  it("doesn't spend a try on something that can't be a code", async () => {
    await password();
    asked = [];
    expect((await code("12345")).error).toBe("A code from your phone has six digits. A spare code looks like a1B2c-D3e4F.");
    expect(asked).toEqual([]);
    expect(asksForCode()).toBe(true);
  });

  it("keeps what was chosen when the code was wrong", async () => {
    await password();
    expect(await code("000000", { trust: "on" })).toMatchObject({ codeFor: EMAIL, trust: true });
    expect(await code("000000")).toMatchObject({ trust: false });
  });

  it("counts down the tries, then goes back to the password", async () => {
    await password();
    const answers = [];
    for (let i = 0; i < 5; i++) answers.push((await code("000000")).error);
    expect(answers.map((text) => /(\d|one) tr(y|ies) left/.exec(text!)?.[1])).toEqual(["4", "3", "2", "one", undefined]);
    expect(answers[0]).toMatch(/^That code isn't right\./);
    expect(answers[4]).toBe("That was the fifth wrong code. Start again with your password, and you get five more.");
    expect(asksForCode()).toBe(false);
    await password();
    expect((await code("000000")).error).toMatch(/You have 4 tries left/);
  });

  it("says that nothing is accepted for a while after ten wrong codes, also when the next one is right", async () => {
    let last: { error?: string; to?: string } = {};
    for (let round = 0; round < 2; round++) {
      await password();
      for (let i = 0; i < 5; i++) last = await code("000000");
    }
    expect(last.error).toMatch(/^Too many wrong codes\. .*15 minutes/);
    expect(asksForCode()).toBe(false);
    await password();
    expect((await code(CODE)).error).toMatch(/^Too many wrong codes\. .*15 minutes/);
    expect(isIn()).toBe(false);
  });

  it("counts from the start again after a code that was right", async () => {
    await password();
    for (let i = 0; i < 4; i++) await code("000000");
    expect(await code(CODE)).toEqual({ to: "/" });
    await password();
    expect((await code("000000")).error).toMatch(/You have 4 tries left/);
  });

  it("says in plain words that Dokploy wants it slower, after waiting once by itself", async () => {
    await password();
    vi.useFakeTimers();
    limited = 1;
    const patient = code(CODE);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await patient).toEqual({ to: "/" });
    await password();
    limited = 2;
    const refused = code(CODE);
    await vi.advanceTimersByTimeAsync(1_500);
    expect((await refused).error).toBe("That was a bit fast. Wait ten seconds, then try again.");
    expect(asksForCode()).toBe(true);
  });

  it("starts again with the password after ten minutes", async () => {
    await password();
    vi.useFakeTimers({ now: Date.now() + 10 * 60_000 + 1 });
    expect(asksForCode()).toBe(false);
    expect((await code(CODE)).error).toBe("The code request expired. Sign in again with your password.");
    expect(isIn()).toBe(false);
  });

  it("goes back to the password when the person wants to", async () => {
    await password();
    expect(await submit({ again: "1", code: "" })).toEqual({});
    expect(asksForCode()).toBe(false);
  });

  it("says that Dokploy is away instead of blaming the code", async () => {
    await password();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    expect((await code(CODE)).error).toBe("Dokploy doesn't answer right now. Try again in a minute.");
    expect(asksForCode()).toBe(true);
  });

  it("remembers a trusted browser, and gets a new cookie for it each time", async () => {
    await password();
    await code(CODE, { trust: "on" });
    const first = jar.get("switchyard_trusted")!;
    expect(first.options).toMatchObject({ httpOnly: true, sameSite: "lax", path: "/login", maxAge: 30 * 24 * 3600 });
    jar.delete("switchyard_session");
    expect(await password()).toEqual({ to: "/" });
    expect(isIn()).toBe(true);
    expect(jar.get("switchyard_trusted")!.value).not.toBe(first.value);
    jar.delete("switchyard_session");
    expect(await password()).toEqual({ to: "/" });
  });

  it("asks a browser again after thirty days", async () => {
    await password();
    await code(CODE, { trust: "on" });
    vi.useFakeTimers({ now: Date.now() + 30 * 24 * 3600_000 + 1 });
    expect(await password()).toEqual({ codeFor: EMAIL });
    expect(asksForCode()).toBe(true);
  });

  it("never hands one of Dokploy's cookies to the browser", async () => {
    await password();
    const seen = [...jar.values()].map(({ value }) => value);
    await code(CODE, { trust: "on" });
    seen.push(...[...jar.values()].map(({ value }) => value));
    expect(seen).toHaveLength(3);
    for (const value of seen) expect(value + Buffer.from(value, "base64url").toString("latin1")).not.toMatch(/better-auth|waiting-|trust-|session-/);
    for (const { options } of jar.values()) expect(options).toMatchObject({ httpOnly: true, sameSite: "lax" });
  });

  it("doesn't take one of its cookies for another", async () => {
    await password();
    const pending = jar.get("switchyard_code")!.value;
    expect(session.openSession(pending)).toBeNull();
    expect(twoStep.openTrusted(pending)).toBeUndefined();
    expect(twoStep.openWaiting(session.sealSession({ dokployCookie: "x=y", email: EMAIL }))).toBeNull();
  });

  it("makes Switchyard's own key again when an owner signs in and it is gone", async () => {
    stored = "a-key-that-was-removed";
    await password();
    await code(CODE);
    await vi.waitFor(() => expect(keys.has(stored!)).toBe(true));
  });
});

describe("the settings for signing in", () => {
  const call = async (route: { [method: string]: unknown }, method: string, body?: unknown) => {
    const cookie = jar.get("switchyard_session");
    const request = new Request("http://dashboard.test/api/agent/sign-in", { method, headers: cookie ? { cookie: `switchyard_session=${cookie.value}` } : {}, ...(body ? { body: JSON.stringify(body) } : {}) });
    const response = await (route[method] as (request: Request) => Promise<Response>)(request);
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const activity = async () => (await import("./core/activity")).listActivity({ limit: 20 }).map(({ title, actor }) => `${actor.name}: ${title}`);
  beforeEach(async () => { await password(); asked = []; });

  it("turns it on with the password, the picture and a code", async () => {
    expect((await call(settings, "GET")).body).toEqual({ on: false, email: EMAIL, people: expect.stringMatching(/^http.*\/settings\/users$/) });
    const start = await call(settings, "POST", { password: PASSWORD });
    expect(start.status).toBe(200);
    expect(start.body).toMatchObject({ key: "JBSW Y3DP EHPK 3PXP", spareCodes: SPARE });
    expect(start.body.picture).toMatch(/^<svg/);
    expect(start.body.address).toMatch(/^otpauth:\/\/totp\//);
    expect(asked.find(({ path }) => path.endsWith("enable"))!.body.issuer).toBe("Switchyard");
    expect(on).toBe(false);

    const wrong = await call(settings, "PATCH", { on: true, code: "000000" });
    expect(wrong).toEqual({ status: 400, body: { error: expect.stringMatching(/^That code isn't right\./) } });
    expect(on).toBe(false);

    const before = jar.get("switchyard_session")!.value;
    expect(await call(settings, "PATCH", { on: true, code: "123 456" })).toEqual({ status: 200, body: { on: true, email: EMAIL } });
    expect(on).toBe(true);
    // Dokploy ends the old session. The person stays signed in.
    expect(jar.get("switchyard_session")!.value).not.toBe(before);
    expect((await call(settings, "GET")).body).toEqual({ on: true, spareLeft: 10, email: EMAIL, people: expect.stringMatching(/^http.*\/settings\/users$/) });
    expect(await activity()).toEqual([`${EMAIL}: Turned on two-step sign-in`]);
  });

  it("makes sure first that Switchyard's own key exists and works", async () => {
    stored = "a-key-that-was-removed";
    await call(settings, "POST", { password: PASSWORD });
    expect(keys.has(stored!)).toBe(true);
    expect(asked.findIndex(({ path }) => path === "user.createApiKey")).toBeLessThan(asked.findIndex(({ path }) => path.endsWith("enable")));
  });

  it("isn't turned on when Switchyard would be locked out itself", async () => {
    keysCanBeMade = false;
    const { status, body } = await call(settings, "POST", { password: PASSWORD });
    expect(status).toBe(409);
    expect(body.error).toMatch(/^Switchyard has no working key of its own/);
    expect(asked.some(({ path }) => path.includes("two-factor"))).toBe(false);
    keys.clear();
    expect((await call(settings, "PATCH", { on: true, code: CODE })).status).toBe(409);
    expect(on).toBe(false);
  });

  it("doesn't start again while it is on: that would make the phone's codes wrong at once", async () => {
    on = true;
    expect(await call(settings, "POST", { password: PASSWORD })).toEqual({ status: 409, body: { error: "Two-step sign-in is on already. To use another phone, turn it off and on again." } });
    expect(asked.some(({ path }) => path.includes("two-factor"))).toBe(false);
  });

  it.each(["POST", "PATCH"])("says that the password is wrong (%s)", async (method) => {
    if (method === "PATCH") on = true;
    const { status, body } = await call(settings, method, { on: false, password: "wrong", code: CODE });
    expect(status).toBe(400);
    expect(body.error).toBe("That isn't your password.");
  });

  it("is turned off with the password and a code, not with one of them", async () => {
    on = true;
    expect((await call(settings, "PATCH", { on: false, password: PASSWORD })).status).toBe(400);
    expect((await call(settings, "PATCH", { on: false, code: CODE })).status).toBe(400);
    expect((await call(settings, "PATCH", { on: false, password: PASSWORD, code: "000000" })).body.error).toMatch(/isn't right.*4 tries left/);
    expect(on).toBe(true);
    expect(await call(settings, "PATCH", { on: false, password: PASSWORD, code: CODE })).toEqual({ status: 200, body: { on: false, email: EMAIL } });
    expect(on).toBe(false);
    expect((await call(settings, "GET")).status).toBe(200);
    expect(await activity()).toEqual([`${EMAIL}: Turned off two-step sign-in`]);
  });

  it("is turned off with a spare code as well, for a lost phone", async () => {
    on = true;
    expect((await call(settings, "PATCH", { on: false, password: PASSWORD, code: SPARE[0] })).status).toBe(200);
    expect(on).toBe(false);
  });

  it("doesn't let anybody guess codes to turn it off", async () => {
    on = true;
    const answers = [];
    for (let i = 0; i < 6; i++) answers.push(await call(settings, "PATCH", { on: false, password: PASSWORD, code: "000000" }));
    expect(answers[4].body.error).toMatch(/^Too many wrong codes\. .*15 minutes/);
    expect((await call(settings, "PATCH", { on: false, password: PASSWORD, code: CODE })).body.error).toMatch(/^Too many wrong codes/);
    expect(on).toBe(true);
    vi.useFakeTimers({ now: Date.now() + 15 * 60_000 + 1 });
    expect((await call(settings, "PATCH", { on: false, password: PASSWORD, code: CODE })).status).toBe(200);
  });

  it("counts the spare codes that were used, and says so under Activity without the email in the title", async () => {
    on = true;
    await password();
    await code("aB3dE-fG4hI");
    expect((await call(settings, "GET")).body).toMatchObject({ on: true, spareLeft: 9 });
    expect(await activity()).toEqual(["Switchyard: Somebody signed in with a spare code. 9 are left"]);
    await call(spareCodes, "POST", { password: PASSWORD });
    expect((await call(settings, "GET")).body).toMatchObject({ spareLeft: 10 });
  });

  it("makes new spare codes", async () => {
    on = true;
    expect((await call(spareCodes, "POST", { password: "wrong" })).body.error).toBe("That isn't your password.");
    expect(await call(spareCodes, "POST", { password: PASSWORD })).toEqual({ status: 200, body: { spareCodes: ["nEw11-cOdE1", "nEw22-cOdE2"] } });
    expect(await activity()).toEqual([`${EMAIL}: Made new spare codes for signing in`]);
  });

  it.each(["asked to", "turned on again"])("asks trusted browsers for a code again when %s", async (how) => {
    on = true;
    jar.delete("switchyard_session");
    await password();
    await code(CODE, { trust: "on" });
    vi.useFakeTimers({ now: Date.now() + 5 });
    if (how === "asked to") {
      expect((await call(others, "DELETE")).status).toBe(200);
      expect(await activity()).toEqual([`${EMAIL}: Signed out every other browser and phone`]);
    } else {
      await call(settings, "PATCH", { on: false, password: PASSWORD, code: CODE });
      await call(settings, "POST", { password: PASSWORD });
      await call(settings, "PATCH", { on: true, code: CODE });
    }
    jar.delete("switchyard_session");
    expect(await password()).toEqual({ codeFor: EMAIL });
    expect(asksForCode()).toBe(true);
  });

  describe("a phone that got lost while it was signed in", () => {
    let onThePhone: string;
    /** What the phone still sees. */
    const phone = async () => {
      const mine = jar.get("switchyard_session")!;
      jar.set("switchyard_session", { value: onThePhone, options: {} });
      const { status } = await call(settings, "GET");
      jar.set("switchyard_session", mine);
      return status;
    };
    beforeEach(async () => {
      const mine = jar.get("switchyard_session")!;
      await password();
      onThePhone = jar.get("switchyard_session")!.value;
      jar.set("switchyard_session", mine);
      expect(await phone()).toBe(200);
    });

    it.each([false, true])("is out at once when the owner says so, and the owner stays in (two-step sign-in: %s)", async (twoStep) => {
      on = twoStep;
      expect(await call(others, "DELETE")).toEqual({ status: 200, body: {} });
      expect(await phone()).toBe(401);
      expect((await call(settings, "GET")).status).toBe(200);
      expect(await activity()).toEqual([`${EMAIL}: Signed out every other browser and phone`]);
    });

    // Dokploy only looks at the first hundred sign-ins an account ever had, and long expired ones count.
    it("is out even when Dokploy overlooks it, and here it goes on", async () => {
      vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => url.endsWith("revoke-other-sessions") ? Response.json({ status: true }) : pretend(url, init)));
      expect(await phone()).toBe(200);
      expect(await call(others, "DELETE")).toEqual({ status: 200, body: {} });
      expect(await phone()).toBe(401);
      expect((await call(settings, "GET")).status).toBe(200);
    });

    it("isn't called out when Dokploy didn't do it", async () => {
      vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => { if (url.endsWith("revoke-other-sessions")) throw new TypeError("fetch failed"); return pretend(url, init); }));
      expect(await call(others, "DELETE")).toEqual({ status: 502, body: { error: "Dokploy doesn't answer right now. Try again in a minute." } });
      vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => url.endsWith("revoke-other-sessions") ? new Response("{}", { status: 500 }) : pretend(url, init)));
      expect(await call(others, "DELETE")).toMatchObject({ status: 502, body: { error: expect.stringMatching(/^Dokploy couldn't end the other sign-ins/) } });
      expect(await activity()).toEqual([]);
    });

    it("is out as well when two-step sign-in is turned on: it came in with the password alone", async () => {
      await call(settings, "POST", { password: PASSWORD });
      expect((await call(settings, "PATCH", { on: true, code: CODE })).status).toBe(200);
      expect(await phone()).toBe(401);
      expect((await call(settings, "GET")).body).toEqual({ on: true, spareLeft: 10, email: EMAIL, people: expect.stringMatching(/^http.*\/settings\/users$/) });
    });
  });

  describe("in the desktop app, whose window came in with a key", () => {
    beforeEach(() => {
      keys.add("the-app's-key");
      jar.set("switchyard_session", { value: session.sealSession({ dokployCookie: "", dokployKey: "the-app's-key", email: EMAIL }), options: {} });
    });

    it("turns it on", async () => {
      expect((await call(settings, "POST", { password: "wrong" }))).toEqual({ status: 400, body: { error: "That isn't your password." } });
      expect((await call(settings, "POST", { password: PASSWORD })).body).toMatchObject({ spareCodes: SPARE });
      expect(await call(settings, "PATCH", { on: true, code: CODE })).toEqual({ status: 200, body: { on: true, email: EMAIL } });
      expect((await call(settings, "GET")).body).toEqual({ on: true, spareLeft: 10, email: EMAIL, people: expect.stringMatching(/^http.*\/settings\/users$/) });
    });

    it.each([CODE, SPARE[0]])("turns it off with the password and a code (%s)", async (typed) => {
      on = true;
      expect((await call(settings, "PATCH", { on: false, password: "wrong", code: typed })).body.error).toBe("That isn't your password.");
      expect((await call(settings, "PATCH", { on: false, password: PASSWORD, code: "000000" })).body.error).toMatch(/isn't right.*4 tries left/);
      expect(on).toBe(true);
      expect((await call(settings, "PATCH", { on: false, password: PASSWORD, code: typed })).status).toBe(200);
      expect(on).toBe(false);
      expect((await call(settings, "GET")).body).toEqual({ on: false, email: EMAIL, people: expect.stringMatching(/^http.*\/settings\/users$/) });
    });

    it("says how to get new spare codes", async () => {
      on = true;
      expect(await call(spareCodes, "POST", { password: PASSWORD })).toEqual({ status: 409, body: { error: "For this, sign out first, and sign in with your password and a code." } });
    });

    it("ends the other sign-ins with the password and a code, and leaves none of its own behind", async () => {
      on = true;
      expect((await call(settings, "GET")).body).toEqual({ on: true, spareLeft: 10, email: EMAIL, people: expect.stringMatching(/^http.*\/settings\/users$/), byKey: true });
      expect(sessions.size).toBe(1);
      expect(await call(others, "DELETE", { password: "wrong", code: CODE })).toEqual({ status: 400, body: { error: "That isn't your password." } });
      expect(sessions.size).toBe(1);
      expect(await call(others, "DELETE", { password: PASSWORD, code: CODE })).toEqual({ status: 200, body: {} });
      expect(sessions.size).toBe(0);
      expect((await call(settings, "GET")).status).toBe(200);
    });

    it("keeps the key when somebody signs out: only the window forgets it", async () => {
      await expect(login.logoutAction()).rejects.toThrow("to /login");
      expect(jar.has("switchyard_session")).toBe(false);
      expect(asked.some(({ path }) => path.includes("sign-out"))).toBe(false);
    });
  });

  it("is for owners only", async () => {
    role = "member";
    for (const [route, method] of [[settings, "GET"], [settings, "POST"], [settings, "PATCH"], [spareCodes, "POST"], [others, "DELETE"]] as const) {
      expect((await call(route, method, method === "GET" ? undefined : { password: PASSWORD })).status).toBe(403);
    }
    jar.clear();
    expect((await call(settings, "GET")).status).toBe(401);
  });
});
