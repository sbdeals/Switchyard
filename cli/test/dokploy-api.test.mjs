import assert from "node:assert/strict";
import test from "node:test";

import { httpReady, signUp, uploadApplication, UserError } from "../dist/lib.js";

const base = "http://localhost:3000";

test("httpReady tells Dokploy from another program on its port", async (t) => {
  const health = (status) => Response.json({ result: { data: { json: { status } } } });
  const cases = [
    ["Dokploy", () => health("ok"), true],
    ["an older Dokploy", () => health("not_cloud"), true],
    ["Dokploy without its database", () => Response.json({ error: { json: { message: "fetch failed" } } }, { status: 500 }), false],
    ["a web app that answers everything", () => new Response("<!doctype html>"), false],
    ["a web app that wants a sign-in", () => new Response(null, { status: 302, headers: { location: "/login" } }), false],
    ["another API", () => Response.json({ status: "ok" }), false],
    ["an empty answer in JSON", () => new Response("null"), false],
    ["nothing", () => { throw new TypeError("fetch failed"); }, false],
  ];
  const fetch = t.mock.method(globalThis, "fetch", async () => {});
  for (const [who, answer, ready] of cases) {
    fetch.mock.mockImplementation(async (url) => {
      assert.equal(url, `${base}/api/trpc/settings.health`);
      return answer();
    });
    assert.equal(await httpReady(base), ready, who);
  }
});

test("uploadApplication sends one authenticated multipart ZIP request that triggers the deploy", async (t) => {
  const archive = Uint8Array.from([80, 75, 3, 4]);
  const fetch = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, `${base}/api/application.dropDeployment`);
    assert.equal(init.method, "POST");
    assert.deepEqual(init.headers, { Origin: base, Cookie: "session=test" });
    assert.equal(init.redirect, "manual");
    assert.ok(init.signal instanceof AbortSignal);
    assert.ok(init.body instanceof FormData);
    assert.equal(init.body.get("applicationId"), "app-id");
    assert.equal(init.body.get("dropBuildPath"), "");
    const file = init.body.get("zip");
    assert.equal(file.name, "source.zip");
    assert.equal(file.type, "application/zip");
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()), archive);
    return new Response("true");
  });

  await uploadApplication(base, "session=test", "app-id", archive);
  assert.equal(fetch.mock.callCount(), 1);
});

test("uploadApplication explains upload limits without hiding an HTTP 413", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("too large", { status: 413 }));
  await assert.rejects(uploadApplication(base, "session=test", "app-id", new Uint8Array()), {
    name: "UserError",
    message: /Upload too large.*\.gitignore or \.dockerignore/,
  });
});

test("uploadApplication distinguishes expired authentication from missing permission", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("Unauthorized", { status: 401 }));
  await assert.rejects(uploadApplication(base, "session=test", "app-id", new Uint8Array()), /Not logged in.*401/);
  fetch.mock.mockImplementation(async () => new Response("Forbidden", { status: 403 }));
  await assert.rejects(uploadApplication(base, "session=test", "app-id", new Uint8Array()), /denied permission.*403/);
});

test("uploadApplication reports HTTP failure without echoing upstream credentials", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("session=private debug response", { status: 500 }));
  await assert.rejects(uploadApplication(base, "session=test", "app-id", new Uint8Array()), {
    name: "UserError",
    message: "Dokploy upload failed (HTTP 500). Check the deployment in the dashboard before retrying.",
  });
});

test("uploadApplication reports an unavailable platform", async (t) => {
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("fetch failed"); });
  await assert.rejects(uploadApplication(base, "session=test", "app-id", new Uint8Array()), (error) => {
    assert.ok(error instanceof UserError);
    assert.match(error.message, /Cannot upload.*platform is running.*switchyard up/);
    return true;
  });
});

test("uploadApplication does not encourage duplicate deployments after an upload timeout", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
  });
  await assert.rejects(uploadApplication(base, "session=test", "app-id", new Uint8Array()), /Upload timed out.*before retrying/);
});

test("first-admin registration declines redirects and keeps response data out of diagnostics", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.equal(init.redirect, "manual");
    return new Response("private upstream debug trace", { status: 307 });
  });
  assert.deepEqual(await signUp(base, "Admin", "admin@example.test", "private"), {
    status: "unreachable", message: "Registration endpoint returned HTTP 307.",
  });
  fetch.mock.mockImplementation(async () => new Response("private registration echo", { status: 403 }));
  assert.deepEqual(await signUp(base, "Admin", "admin@example.test", "private"), {
    status: "rejected", message: "HTTP 403",
  });
  fetch.mock.mockImplementation(async () => new Response("private", { status: 429, headers: { "retry-after": "8" } }));
  await assert.rejects(signUp(base, "Admin", "admin@example.test", "private"), /rate limiting registrations; retry in 8 s/);
});
