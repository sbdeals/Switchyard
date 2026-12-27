import assert from "node:assert/strict";
import test from "node:test";
import { uploadPortEnvironment } from "../dist/lib.js";

const managed = (port) => `PORT=${port} # Switchyard-provided PORT (managed:${port})`;

test("upload defaults to a visible dashboard-compatible managed PORT", () => {
  assert.equal(uploadPortEnvironment({}), managed(3000));
  assert.equal(uploadPortEnvironment({ env: null }), managed(3000));
  assert.equal(uploadPortEnvironment({ env: "A=keep\r\n" }), `A=keep\r\n${managed(3000)}\r\n`);
});

test("upload follows a valid generated route, then a custom route, then the current managed value", () => {
  assert.equal(uploadPortEnvironment({ env: managed(3000), domains: [
    { host: "old.example.test", port: 3000 }, { host: "web.203.0.113.10.sslip.io", port: 8000 },
  ] }), managed(8000));
  assert.equal(uploadPortEnvironment({ domains: [
    { host: "invalid.example.test", port: 0 }, { host: "web.example.test", port: 5006 },
  ] }), managed(5006));
  assert.equal(uploadPortEnvironment({ env: managed(8000) }), managed(8000));
});

test("a Dockerfile's port beats the default, but not an existing URL or the user's PORT", () => {
  assert.equal(uploadPortEnvironment({}, 8123), managed(8123));
  // A managed 3000 without a URL was only ever a guess.
  assert.equal(uploadPortEnvironment({ env: managed(3000) }, 8123), managed(8123));
  assert.equal(uploadPortEnvironment({ env: managed(3000), domains: [{ host: "web.example.test", port: 3000 }] }, 8123), managed(3000));
  assert.equal(uploadPortEnvironment({ env: "PORT=5006" }, 8123), "PORT=5006");
});

for (const env of ["PORT=5006", "export PORT='5006'", 'PORT="5006"', "PORT=`5006`", "PORT: 5006", "PORT=", "PORT=not-valid", 'PORT="unclosed', "PORT=${{project.PORT}}", "PORT=5006\nPORT=8080"]) {
  test(`upload never replaces user PORT: ${env}`, () => {
    assert.equal(uploadPortEnvironment({ env, domains: [{ host: "web.example.test", port: 3000 }] }), env);
  });
}

for (const quote of ['"', "'", "`"]) {
  test(`upload ignores PORT/markers inside multiline ${quote} values`, () => {
    const env = `MULTI=${quote}first\n${managed(8000)}\nlast${quote}`;
    assert.equal(uploadPortEnvironment({ env }), `${env}\n${managed(3000)}`);
  });
}

test("an edited managed PORT stays user-owned even after changing back", () => {
  const edited = managed(3000).replace("PORT=3000", "PORT=5006");
  const saved = uploadPortEnvironment({ env: edited });
  assert.equal(saved, "PORT=5006 ");
  const restored = saved.replace("5006", "3000");
  assert.equal(uploadPortEnvironment({ env: restored, domains: [{ host: "web.example.test", port: 8000 }] }), restored);
});

test("upload follows dotenv's unmatched-quote fallback without replacing user PORT", () => {
  const env = 'MULTI="first\nPORT=5006';
  assert.equal(uploadPortEnvironment({ env }), env);
});

test("upload preserves dotenv PORT declarations with multiline or non-ASCII whitespace", () => {
  for (const env of ["PORT\n=5006", "export\nPORT=5006", "PORT\u00a0=5006"]) {
    assert.equal(uploadPortEnvironment({ env }), env);
  }
});

test("upload preserves a marker in a multiline value whose quote starts on the next line", () => {
  const env = `MULTI=\r\n  "first\r\n${managed(8000)}\r\nlast"\r\n`;
  assert.equal(uploadPortEnvironment({ env }), `${env}${managed(3000)}\r\n`);
});

test("a CRLF after a dotenv colon separator starts the value on the following line", () => {
  const env = "DESCRIPTION:\r\nPORT=5006";
  assert.equal(uploadPortEnvironment({ env }), `${env}\r\n${managed(3000)}`);
});

test("upload picks the oldest primary route independently of Dokploy result order", () => {
  for (const suffix of ["example.test", "203.0.113.10.sslip.io"]) {
    const domains = [
      { host: `first.${suffix}`, port: 8080, uniqueConfigKey: 34 },
      { host: `later.${suffix}`, port: 5006, uniqueConfigKey: 87 },
    ];
    assert.equal(uploadPortEnvironment({ domains }), managed(8080));
    assert.equal(uploadPortEnvironment({ domains: domains.reverse() }), managed(8080));
  }
});

test("a disabled generated URL cannot retarget the listener of an active custom domain", () => {
  const domains = [
    { host: "stale.203.0.113.10.sslip.io", port: 8000, enabled: false },
    { host: "web.example.test", port: 8080, enabled: true },
  ];
  assert.equal(uploadPortEnvironment({ domains }), managed(8080));
});
