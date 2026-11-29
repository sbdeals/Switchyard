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
