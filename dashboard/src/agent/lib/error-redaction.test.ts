import { describe, expect, it } from "vitest";
import { createErrorRedactor, createTextRedactor, redactErrorMessage } from "./error-redaction";

const fallback = "Could not save settings.";

describe("redactErrorMessage", () => {
  it.each(["connect ECONNREFUSED 127.0.0.1:3000", "Invalid replicas: must be nonnegative"])(
    "preserves useful diagnostics (%s)", (message) => {
      expect(redactErrorMessage(new Error(message), fallback)).toBe(message);
      expect(redactErrorMessage(message, fallback)).toBe(message);
    },
  );

  it("scrubs every URL and webhook token in quoted backend error prose", () => {
    const message = 'ECONNREFUSED "https://user:SECRET@host/api/deploy/TOKEN"; retry=ssh://other:SECOND@host/repo, {"url":"//name:THIRD@host/api/deploy/FOURTH?retry=1"}';

    expect(redactErrorMessage(message, fallback)).toBe(
      'ECONNREFUSED "https://host/api/deploy/***"; retry=ssh://host/repo, {"url":"//host/api/deploy/***?retry=1"}',
    );
  });

  it("scrubs malformed URL userinfo and bare deploy-token paths", () => {
    expect(redactErrorMessage("Invalid https://user:bad token@host and /api/deploy/SECRET", fallback))
      .toBe("Invalid https://host and /api/deploy/***");
  });

  it.each([
    ["HTTPS://user:secret@host/path", "HTTPS://host/path"],
    ["custom+scheme.42://user:secret@host/path", "custom+scheme.42://host/path"],
    ["https:/user:secret@host/path", "https:/host/path"],
    ["//user:secret@host/path", "//host/path"],
  ])("retains credential scrubbing for every URL introducer (%s)", (message, expected) => {
    expect(redactErrorMessage(message, fallback)).toBe(expected);
  });

  it("preserves large plain build-log lines without unbounded scheme scanning", () => {
    const message = "x".repeat(256_000);
    expect(redactErrorMessage(message, fallback)).toBe(message);
    expect(redactErrorMessage(`${message}@example.test`, fallback)).toBe(`${message}@example.test`);
  });

  describe("a line of 256 KB", () => {
    const size = 256 * 1024;
    const repeated = (text: string) => text.repeat(Math.ceil(size / text.length)).slice(0, size);
    const random = (alphabet: string) => {
      let state = 1;
      return Array.from({ length: size }, () => {
        state = (state * 1_664_525 + 1_013_904_223) % 2 ** 32;
        return alphabet[Math.floor(state / 2 ** 32 * alphabet.length)];
      }).join("");
    };
    const letters = "abcdefghijklmnopqrstuvwxyz";

    it.each([
      ["one letter", "x".repeat(size)],
      ["one digit", "1".repeat(size)],
      ["dots", ".".repeat(size)],
      ["random letters", random(letters)],
      ["hex", random("0123456789abcdef")],
      ["base64", random(`${letters}${letters.toUpperCase()}0123456789+/`)],
      ...["\"", "'", "://", ":/@", "http://", "?token=", "authorization:", "TOKEN", "TOKEN_", " TOKEN=\"", "bearer ", "a@", " "]
        .map((text) => [`${JSON.stringify(text)} repeated`, repeated(text)]),
    ])("is masked without delay: %s", (_, line) => {
      // A few milliseconds each on a quiet machine; the limit is for slow ones.
      for (const text of [line, `/:/@/${line}`, `${line}@://`, ` ${line}=<`]) {
        const started = performance.now();
        redactErrorMessage(text, fallback, ["submitted-secret"]);
        expect(performance.now() - started).toBeLessThan(2_000);
      }
    });
  });

  it.each([
    ["1https:/user:SECRET@host/path", "1https:/host/path"],
    ["12://user:SECRET@host/path", "12://host/path"],
    ["at 12:/00@13", "at 12:/00@13"],
    ["https://user:SECRET@host:/foo@bar", "https://host:/foo@bar"],
    ["MY_TOKEN_TOKEN_ID=SECRET", "MY_TOKEN_TOKEN_ID=***"],
    ["name=TOKEN=SECRET", "name=TOKEN=***"],
  ])("finds the start of a URL or name inside longer words (%s)", (message, expected) => {
    expect(redactErrorMessage(message, fallback)).toBe(expected);
  });

  it("can prepare the submitted values once for many messages", () => {
    const redact = createErrorRedactor(["hunter22"], fallback);
    expect(["wrong password hunter22", "", "no secret here"].map(redact)).toEqual(["wrong password ***", fallback, "no secret here"]);
  });

  it("preserves scp Git syntax and noncredential URL path text", () => {
    const message = "Invalid git@host:repo.git; https://host/team/foo:bar@baz.git";
    expect(redactErrorMessage(message, fallback)).toBe(message);
  });

  it.each([
    ["Request failed: Bearer BEARER_SENTINEL", "Request failed: Bearer ***"],
    ["Authorization: Custom AUTH_SENTINEL\nInvalid URL", "Authorization: ***\nInvalid URL"],
    ["Authorization: Custom prefix,AUTH_SENTINEL;OTHER_SENTINEL\nInvalid URL", "Authorization: ***\nInvalid URL"],
    ['{"Authorization": "Bearer AUTH_JSON_SENTINEL"}', '{"Authorization": ***}'],
    ["Cookie: better-auth.session_token=COOKIE_SENTINEL\nInvalid URL", "Cookie: ***\nInvalid URL"],
    ["x-api-key: APIKEY_SENTINEL\nInvalid URL", "x-api-key: ***\nInvalid URL"],
    ["https://host/api?token=QUERY_SENTINEL&retry=1", "https://host/api?token=***&retry=1"],
    ["https://host/api?access_token=ACCESS_SENTINEL#status", "https://host/api?access_token=***#status"],
    ["https://host/api?token=prefix,QUERY_SENTINEL;OTHER_SENTINEL&retry=1#status", "https://host/api?token=***&retry=1#status"],
    ["SECRET=ENV_SENTINEL; Invalid URL", "SECRET=*** Invalid URL"],
    ["SECRET=prefix,ENV_SENTINEL&OTHER_SENTINEL Invalid URL", "SECRET=*** Invalid URL"],
    ['APP_SECRET="ENV_SENTINEL with spaces"; Invalid URL', "APP_SECRET=***; Invalid URL"],
    ["SECRET_KEY='ENV_SENTINEL with spaces'; Invalid URL", "SECRET_KEY=***; Invalid URL"],
    ["RUN PGPASSWORD=ENV_SENTINEL psql -h db", "RUN PGPASSWORD=*** psql -h db"],
    ["SSH_PASSPHRASE=ENV_SENTINEL ssh-add key", "SSH_PASSPHRASE=*** ssh-add key"],
  ])("scrubs structured credentials without submitted values (%s)", (message, expected) => {
    expect(redactErrorMessage(new Error(message), fallback)).toBe(expected);
    expect(redactErrorMessage(message, fallback)).toBe(expected);
  });

  it("only reads the message, scrubbing credentials without exposing stack or cause", () => {
    const error = new Error([
      "Invalid URL http://USER_SENTINEL:PASSWORD_SENTINEL@host/api?token=QUERY_SENTINEL",
      "Bearer BEARER_SENTINEL",
      "Authorization: Basic AUTH_SENTINEL",
      "SECRET=ENV_SENTINEL",
    ].join("\n"), { cause: new Error("Bearer CAUSE_SENTINEL") });
    error.stack = "Authorization: STACK_SENTINEL";

    const message = redactErrorMessage(error, fallback);
    expect(message).toBe([
      "Invalid URL http://host/api?token=***",
      "Bearer ***",
      "Authorization: ***",
      "SECRET=***",
    ].join("\n"));
    expect(message).not.toContain("SENTINEL");
  });

  it("replaces every occurrence of submitted values, longest first", () => {
    expect(redactErrorMessage("Invalid SECRET_LONG, SECRET and SECRET_LONG", fallback, ["SECRET", "SECRET_LONG"]))
      .toBe("Invalid ***, *** and ***");
  });

  it.each(["battery correct garden", 'say "cheese" now', "SUe>3Csn<77SAV", "a&b=c#d?e", "back\\slash/and@more"])(
    "replaces all of a value that the patterns would cut: %s", (value) => {
      const redact = createTextRedactor([value], "fallback");
      expect(redact(`STRIPE_SECRET_KEY=${value}`)).toBe("STRIPE_SECRET_KEY=***");
      expect(redact(`GET /callback?token=${value} 200`)).toBe("GET /callback?token=*** 200");
    });

  it.each([
    ["Python's JSON", String.raw`"S\u00fc\u00df & \"Salz\" <7>/9!'(x)"`], ["Go's JSON", String.raw`"Süß \u0026 \"Salz\" \u003c7\u003e/9!'(x)"`], ["PHP's JSON", String.raw`"S\u00fc\u00df & \"Salz\" <7>\/9!'(x)"`],
    ["a JSON in a JSON", String.raw`"\"Süß & \\\"Salz\\\" <7>/9!'(x)\""`], ["PHP's careful JSON", String.raw`"S\u00fc\u00df \u0026 \u0022Salz\u0022 \u003C7\u003E\/9!\u0027(x)"`],
    ["an address", "S%C3%BC%C3%9F%20%26%20%22Salz%22%20%3C7%3E%2F9!'(x)"], ["a form", "S%C3%BC%C3%9F+%26+%22Salz%22+%3C7%3E%2F9%21%27%28x%29"], ["a careful address", "S%C3%BC%C3%9F%20%26%20%22Salz%22%20%3C7%3E%2F9%21%27%28x%29"],
    ["small letters in an address", "S%c3%bc%c3%9f+%26+%22Salz%22+%3c7%3e%2f9!%27(x)"], ["an address in an address", "S%25C3%25BC%25C3%259F%2B%2526%2B%2522Salz%2522%2B%253C7%253E%252F9%2521%2527%2528x%2529"],
    ["a page", "Süß &amp; &quot;Salz&quot; &lt;7&gt;/9!&#x27;(x)"], ["a page made by Go", "Süß &amp; &#34;Salz&#34; &lt;7&gt;/9!&#39;(x)"], ["a page made by PHP", "S&uuml;&szlig; &amp; &quot;Salz&quot; &lt;7&gt;/9!&#039;(x)"],
    ["Python itself", String.raw`'S\xfc\xdf & "Salz" <7>/9!\'(x)'`], ["bytes", String.raw`b'S\xc3\xbc\xc3\x9f & "Salz" <7>/9!\'(x)'`], ["a shell", String.raw`'Süß & "Salz" <7>/9!'\''(x)'`], ["another shell", String.raw`'Süß & "Salz" <7>/9!'"'"'(x)'`], ["Ruby's shell", String.raw`S\ü\ß\ \&\ \"Salz\"\ \<7\>/9\!\'\(x\)`],
  ])("replaces a value that is written the way of %s", (_, written) => {
    const redact = createTextRedactor([`Süß & "Salz" <7>/9!'(x)`], "fallback");
    expect(redact(`before ${written} after`)).toMatch(/^before (?:b?'|"|"\\")?\*\*\*(?:'|"|\\"")? after$/);
    expect(redact(`GET /?q=1&api_key=${written} 200`)).not.toMatch(/Salz|7|9|x/);
  });

  it("isn't stopped by a value of any length, or one that can't be written down", () => {
    const long = "ü&\"/ ".repeat(20_000);
    const redact = createTextRedactor([long, "\ud800 & 7", "!!!", "short"], "fallback");
    expect(redact(`a ${long} b \ud800 & 7 c !!! d short`)).toBe("a *** b *** c *** d ***");
    expect(redact(JSON.stringify([long]))).toBe('["***"]');
  });

  it("scrubs JSON-escaped and URL-encoded passwords", () => {
    const password = 'SENTINEL\\with"quotes\nand spaces';
    const message = `Invalid password: ${JSON.stringify(password)} or ${encodeURIComponent(password)}`;

    expect(redactErrorMessage(message, fallback, [password])).toBe('Invalid password: "***" or ***');
  });

  it("scrubs passwords echoed separately from a submitted URL", () => {
    const url = "https://user:SENTINEL%40password@host/repo.git";
    expect(redactErrorMessage(`Invalid ${url}; password SENTINEL@password / SENTINEL%40password`, fallback, [url]))
      .toBe("Invalid ***; password *** / ***");
  });

  it("ignores empty secret values", () => {
    expect(redactErrorMessage("Image is required.", fallback, [undefined, null, ""]))
      .toBe("Image is required.");
  });

  it.each([
    ["Invalid /api/deploy/SENTINEL_webhook", "deploy", "Invalid /api/***/***"],
    ["Invalid https://other:SENTINEL_password@host", "https", "Invalid ***://host"],
  ])("scrubs URL structure before replacing a value that overlaps it (%s)", (message, secret, expected) => {
    expect(redactErrorMessage(message, fallback, [secret])).toBe(expected);
  });

  it("uses the fallback when a truncated backend body may contain part of a secret", () => {
    const secret = "SENTINEL_" + "x".repeat(400);
    const body = `Invalid password: ${secret}`.slice(0, 300);
    expect(redactErrorMessage(`Dokploy application.update failed (400): ${body}`, fallback, [secret]))
      .toBe(fallback);
  });

  it.each([null, undefined, {}, "", " "])("uses the fallback for unusable errors (%s)", (error) => {
    expect(redactErrorMessage(error, fallback)).toBe(fallback);
  });

  it("uses the fallback when runtime secret values cannot safely be scrubbed", () => {
    expect(redactErrorMessage("Invalid input", fallback, [{} as string])).toBe(fallback);
  });
});
