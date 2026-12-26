import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { canonicalJson, contentId, redactPayload } from "./redaction";

vi.mock("server-only", () => ({}));

describe("wire projection", () => {
  it("canonicalizes recursively, including numeric property names, in UTF-16 order", () => {
    const input = { z: [{ b: 1, a: "λ" }], 2: true, 10: null, n: -0 };
    const bytes = '{"10":null,"2":true,"n":0,"z":[{"a":"λ","b":1}]}';
    expect(canonicalJson(input)).toBe(bytes);
    const secret = "synthetic-test-key";
    const key = createHmac("sha256", secret).update('["switchyard/wire-bus","k1","office","content"]').digest();
    const digest = createHmac("sha256", key).update(bytes).digest("hex");
    expect(contentId("office", input, secret)).toBe("hmac-sha256:" + digest);
    expect(contentId("office", JSON.parse(bytes), secret)).toBe("hmac-sha256:" + digest);
    expect(contentId("home", input, secret)).not.toBe("hmac-sha256:" + digest);
    expect(contentId("office", input, "different")).not.toBe("hmac-sha256:" + digest);
    expect(contentId("office", [2, 1], secret)).not.toEqual(contentId("office", [1, 2], secret));
  });

  it("distinguishes raw content even when the projections match", () => {
    const a = { password: "a" }, b = { password: "b" };
    expect(redactPayload(a, "internal")).toEqual(redactPayload(b, "internal"));
    expect(contentId("firm", a, "key")).not.toEqual(contentId("firm", b, "key"));
  });

  it("escapes JSON pointers, respects extra rules, and never mutates the input", () => {
    const original = { "a/~b": [{ "": { api_key: "canary", ssn: "123-45-6789", amount: 33, rate: 10, status: "paid" } }] };
    const before = structuredClone(original);
    const result = redactPayload(original, "restricted-pii", { omitKeys: ["rate"], maskKeys: ["amount"] });
    expect(original).toEqual(before);
    expect(result.redactedPayload).toEqual({ "a/~b": [{ "": { ssn: "[REDACTED]", amount: "[REDACTED]", status: "paid" } }] });
    expect(result.redaction.omitted).toEqual(["/a~1~0b/0//api_key", "/a~1~0b/0//rate"]);
    expect(result.redaction.masked).toEqual(["/a~1~0b/0//amount", "/a~1~0b/0//ssn"]);
  });

  it("omits credential subtrees including case and punctuation variants", () => {
    const keys = ["Password", "secret", "token", "apiKey", "API_KEY", "AUTHORIZATION", "cookie",
      "Set-Cookie", "privateKey", "clientSecret", "bearer", "jwt", "sessionId", "db_pass", "passwordHash"];
    const data = Object.fromEntries(keys.map(key => [key, { value: "raw-canary" }]));
    const result = redactPayload(data, "public");
    expect(result.redactedPayload).toEqual({});
    expect(result.redaction.omitted).toEqual(keys.sort().map(k => "/" + k));
  });

  it("masks even short values when the key identifies PII", () => {
    const keys = ["ssn", "taxId", "EIN", "cardNumber", "PAN", "email", "phone", "accountNumber", "routing",
      "bank", "dob", "date_of_birth", "fullName", "streetAddress", "socialSecurityNumber"];
    const { redaction, redactedPayload } = redactPayload(Object.fromEntries(keys.map(k => [k, 1])), "internal");
    expect(redaction.masked).toEqual(keys.sort().map(k => "/" + k));
    expect(Object.values(redactedPayload as object).every(x => x === "[REDACTED]")).toBe(true);
  });

  it.each(["public", "internal", "private", "restricted-pii"] as const)("prevents unlabelled leaks in %s", dataClass => {
    const values = ["123-45-6789", "12-3456789", "4111 1111 1111 1111", 4111111111111111, 123456789,
      "name@example.test", "call +1 (415) 555-0199", "01/02/1990", "Bearer raw-token", "sk-test-key",
      "Jane Doe", "postgres://user:raw@db", "eyJhbGciOiJIUzI1NiJ9.abc.sig"];
    const projection = redactPayload(values, dataClass);
    expect(projection.redactedPayload).toEqual(values.map(() => "[REDACTED]"));
    expect(projection.redaction.masked).toEqual(values.map((_, i) => "/" + i));
    expect(redactPayload("name@example.test", dataClass).redaction.masked).toEqual([""]);
  });

  it("never emits a raw sensitive path or prototype key", () => {
    const payload = { rows: [{ "name@example.test": true }, { "123-45-6789": "paid" }, JSON.parse('{"__proto__":1}')] };
    const result = redactPayload(payload, "internal");
    expect(result.redaction.masked).toEqual(["/rows/0", "/rows/1", "/rows/2"]);
    expect(JSON.stringify(result)).not.toMatch(/example|6789|__proto__/);
  });

  it("bounds nesting and size and rejects non-JSON inputs", () => {
    const cycle: unknown[] = [];
    cycle.push(cycle);
    for (const input of [cycle, NaN, Infinity, new Date(), [undefined], { x: Symbol() }, new Array(5000).fill(0)]) {
      expect(() => canonicalJson(input)).toThrow("INVALID_ENVELOPE");
    }
    expect(() => canonicalJson("x".repeat(131073))).toThrow("PAYLOAD_TOO_LARGE");
  });
});
