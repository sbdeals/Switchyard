import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.hoisted(() => { process.env.SWITCHYARD_DB = ":memory:"; });
import { run } from "./core/db";
import { changeSettings, getSettings } from "./core/settings";
import { endSessionsOf, openSession, sealSession, sessionFromRequest, SESSION_MAX_AGE } from "./session";
import { shouldSecureCookie } from "./session-cookie";

const secret = "test-only-envelope-secret";
const now = Date.parse("2026-10-27T12:00:00Z");
const payload = { dokployCookie: "dokploy=owner", email: "owner@example.test", iat: now };

// Independent issuer mirrors the desktop envelope, including legacy bad shapes.
function envelope(value: unknown): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", createHash("sha256").update(secret).digest(), iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64url");
}

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", secret);
  vi.useFakeTimers();
  vi.setSystemTime(now);
});

describe("shouldSecureCookie", () => {
  it.each(["https", "HTTPS", " https , http"])("trusts the first forwarded HTTPS scheme: %s", (proto) => {
    expect(shouldSecureCookie(proto, undefined)).toBe(true);
    expect(shouldSecureCookie(proto, "false")).toBe(true);
  });

  it.each([null, undefined, "", "http", "http, https"])("keeps plain HTTP usable: %s", (proto) => {
    expect(shouldSecureCookie(proto, undefined)).toBe(false);
  });

  it.each(["1", "true", "TRUE", " true "])("honors the explicit TLS opt-in: %s", (env) => {
    expect(shouldSecureCookie(null, env)).toBe(true);
    expect(shouldSecureCookie("http", env)).toBe(true);
  });

  it.each([undefined, "", "0", "false", "off", "on", "yes"])("does not enable TLS for other env values: %s", (env) => {
    expect(shouldSecureCookie(null, env)).toBe(false);
  });
});
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

describe("sealed session lifetime and compatibility", () => {
  it("opens existing desktop envelopes unchanged", () => {
    expect(openSession(envelope(payload))).toEqual(payload);
    expect(openSession(sealSession(payload))).toEqual(payload);
  });

  it("takes the desktop app's key in the place of a cookie", () => {
    const withKey = { dokployCookie: "", dokployKey: "key", email: payload.email, iat: now };
    expect(openSession(envelope(withKey))).toEqual(withKey);
    for (const dokployKey of ["", "  ", 1, null]) expect(openSession(envelope({ ...withKey, dokployKey }))).toBeNull();
  });

  it("stamps newly sealed payloads that omit issued-at", () => {
    expect(openSession(sealSession({ dokployCookie: payload.dokployCookie, email: payload.email })))
      .toEqual(payload);
  });

  it("accepts just before expiry and rejects at the seven-day boundary", () => {
    const token = envelope(payload);
    expect(openSession(token, now + SESSION_MAX_AGE * 1000 - 1)).toEqual(payload);
    expect(openSession(token, now + SESSION_MAX_AGE * 1000)).toBeNull();
    expect(openSession(token, now + SESSION_MAX_AGE * 1000 + 1)).toBeNull();
  });

  it.each([undefined, null, "yesterday", 0, -1, now - SESSION_MAX_AGE * 1000, now + 300_001])(
    "rejects undated, invalid, old or future issued-at: %s", (iat) => {
      expect(openSession(envelope({ ...payload, iat }))).toBeNull();
    },
  );

  it("allows at most five minutes of desktop clock skew", () => {
    expect(openSession(envelope({ ...payload, iat: now + 300_000 }))).not.toBeNull();
  });

  it.each([null, {}, { ...payload, dokployCookie: "" }, { ...payload, dokployCookie: "   " },
    { ...payload, dokployCookie: 1 }, { ...payload, email: null }])("rejects malformed envelopes %j", (value) => {
    expect(openSession(envelope(value))).toBeNull();
  });

  it.each([undefined, "x", "garbage", "%%%"])("rejects missing or forged cookies: %s", (token) => {
    expect(openSession(token)).toBeNull();
  });

  it("rejects tampering and cookies sealed with another key", () => {
    const token = Buffer.from(envelope(payload), "base64url");
    token[28] ^= 1;
    expect(openSession(token.toString("base64url"))).toBeNull();
    const valid = envelope(payload);
    vi.stubEnv("SWITCHYARD_SESSION_SECRET", "different-test-key");
    expect(openSession(valid)).toBeNull();
  });

  it("reads only the exact session cookie from the supplied request", () => {
    const token = sealSession(payload);
    const read = (cookie: string) => sessionFromRequest(new Request("http://dashboard.test", { headers: { cookie } }));
    expect(read(`other=x; switchyard_session=${token}; unrelated=y`)).toEqual(payload);
    expect(read(`other_switchyard_session=${token}`)).toBeNull();
    expect(read("switchyard_session=%xx")).toBeNull();
  });
});

describe("signing somebody out everywhere", () => {
  beforeEach(() => run("DELETE FROM settings"));
  const phone = (more: object = {}) => sealSession({ ...payload, ...more });

  it("ends what began before, however the email was typed, and nobody else's", () => {
    const [mine, other] = [phone(), phone({ email: "sam@example.test" })];
    vi.setSystemTime(now + 60_000);
    endSessionsOf("Owner@Example.test ");
    expect(openSession(mine)).toBeNull();
    expect(openSession(other)).toMatchObject({ email: "sam@example.test" });
    expect(openSession(phone({ iat: now + 60_000 }))).toMatchObject({ email: payload.email });
  });

  it("leaves the desktop app's own window alone: its key is on this computer", () => {
    const window = phone({ dokployCookie: "", dokployKey: "k" });
    vi.setSystemTime(now + 60_000);
    endSessionsOf(payload.email);
    expect(openSession(window)).toMatchObject({ dokployKey: "k" });
  });

  it("keeps nobody out because the clock was wrong when it was done", () => {
    vi.setSystemTime(now + 365 * 24 * 3600_000);
    endSessionsOf(payload.email);
    vi.setSystemTime(now + 1_000);
    expect(openSession(phone())).toMatchObject({ email: payload.email });
  });

  it("forgets it once no session can be that old, and works without its notes", () => {
    endSessionsOf(payload.email);
    vi.setSystemTime(now + SESSION_MAX_AGE * 1000);
    endSessionsOf("sam@example.test");
    expect(Object.keys(getSettings("signIn").signedOut)).toEqual(["sam@example.test"]);
    changeSettings("signIn", { signedOut: null as never });
    expect(openSession(phone({ iat: Date.now() }))).toMatchObject({ email: payload.email });
  });
});
