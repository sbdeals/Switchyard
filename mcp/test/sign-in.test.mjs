import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

process.env.DOKPLOY_URL = "https://dokploy.test";
process.env.DOKPLOY_EMAIL = "test@example.test";
process.env.DOKPLOY_PASSWORD = "test-password";

const { TOOLS } = await import("../dist/tools.js");

test("tools that run at the same time share one sign-in", async (t) => {
  let signIns = 0;
  let accepted = "session=1";
  t.mock.method(globalThis, "fetch", async (input, init) => {
    if (new URL(input).pathname === "/api/auth/sign-in/email") {
      signIns++;
      await sleep(20);
      // Dokploy refuses the fourth sign-in within ten seconds.
      return signIns > 3
        ? new Response("{}", { status: 429 })
        : new Response("{}", { headers: { "set-cookie": `session=${signIns}; Path=/` } });
    }
    return init.headers.Cookie === accepted ? Response.json([]) : new Response("{}", { status: 401 });
  });
  const listProjects = TOOLS.find(({ name }) => name === "list_projects");
  const five = async () => (await Promise.all(Array.from({ length: 5 }, () => listProjects.handler({}))))
    .map(({ isError }) => isError === true);

  assert.deepEqual(await five(), Array(5).fill(false));
  assert.equal(signIns, 1);

  accepted = "session=2"; // The first session has expired.
  assert.deepEqual(await five(), Array(5).fill(false));
  assert.equal(signIns, 2);
});

test("a short sign-in limit is waited out once", async (t) => {
  const signIns = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    if (new URL(input).pathname === "/api/auth/sign-in/email") {
      signIns.push(Date.now());
      return signIns.length === 1
        ? new Response("{}", { status: 429, headers: { "x-retry-after": "1" } })
        : new Response("{}", { headers: { "set-cookie": "session=3; Path=/" } });
    }
    return init.headers.Cookie === "session=3" ? Response.json([]) : new Response("{}", { status: 401 });
  });
  const { isError } = await TOOLS.find(({ name }) => name === "list_projects").handler({});
  assert.notEqual(isError, true);
  assert.equal(signIns.length, 2);
  assert(signIns[1] - signIns[0] >= 1990, `waited ${signIns[1] - signIns[0]} ms`);
});

test("two-factor sign-in is named as the reason", async (t) => {
  t.mock.method(globalThis, "fetch", async (input) => new URL(input).pathname === "/api/auth/sign-in/email"
    ? new Response("{}", { headers: { "set-cookie": "better-auth.session_token=; Max-Age=0; Path=/, better-auth.two_factor=a.b; Max-Age=600; Path=/" } })
    : new Response("{}", { status: 401 }));
  const { isError, content } = await TOOLS.find(({ name }) => name === "list_projects").handler({});
  assert.equal(isError, true);
  assert.match(content[0].text, /two-factor sign-in/);
});

test("a failed sign-in is forgotten, and none may take forever", async (t) => {
  const signIns = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    if (new URL(input).pathname === "/api/auth/sign-in/email") {
      signIns.push(init);
      return signIns.length === 1
        ? new Response("{}", { status: 502 })
        : new Response("{}", { headers: { "set-cookie": "session=4; Path=/" } });
    }
    return init.headers.Cookie === "session=4" ? Response.json([]) : new Response("{}", { status: 401 });
  });
  const { handler } = TOOLS.find(({ name }) => name === "list_projects");
  assert.equal((await handler({})).isError, true);
  assert.notEqual((await handler({})).isError, true);
  assert.equal(signIns.length, 2);
  for (const { signal } of signIns) assert(signal instanceof AbortSignal);
});

test("sign-in and API calls reject redirects and keep diagnostics free of upstream secrets", async (t) => {
  const { handler } = TOOLS.find(({ name }) => name === "list_projects");
  const requests = [];
  let failure;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    requests.push(init);
    const login = new URL(input).pathname === "/api/auth/sign-in/email";
    if (login && failure !== 401) {
      return new Response(null, { headers: { "set-cookie": "session=5" } });
    }
    if (failure === "transport") throw new Error("diagnostic-canary");
    return new Response("diagnostic-canary", { status: failure });
  });

  for (const [status, expected] of [
    [401, /sign-in failed \(401\)/],
    [200, /Could not read the Dokploy project\.all response/],
    [502, /project\.all failed \(502\)/],
    ["transport", /Cannot reach Dokploy/],
  ]) {
    failure = status;
    const result = await handler({});
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, expected);
    assert.doesNotMatch(JSON.stringify(result), /diagnostic-canary/);
  }
  assert.ok(requests.some((init) => init.body));
  assert.ok(requests.some((init) => init.headers.Cookie));
  for (const init of requests) assert.equal(init.redirect, "error");
});

test("API responses are time-limited, size-capped and canceled without exposing content", async (t) => {
  let canceled = false;
  let signal;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).includes("sign-in")) return new Response(null, { headers: { "set-cookie": "session=test" } });
    signal = init.signal;
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from("diagnostic-canary"));
        controller.enqueue(new Uint8Array(8 * 1024 * 1024));
      },
      cancel() { canceled = true; },
    }));
  });
  const result = await TOOLS.find(({ name }) => name === "list_projects").handler({});
  assert.equal(result.isError, true);
  assert.doesNotMatch(JSON.stringify(result), /diagnostic-canary/);
  assert.ok(signal instanceof AbortSignal);
  assert.equal(canceled, true);
});

test("MCP refuses a sign-in with only an empty cookie", async (t) => {
  const { request } = await import("../dist/dokploy.js?empty-cookie");
  const requests = t.mock.method(globalThis, "fetch", async () =>
    new Response(null, { headers: { "set-cookie": "session=; Path=/" } }));
  await assert.rejects(request("project.all"), /no usable session cookie/);
  assert.equal(requests.mock.callCount(), 1);
});

test("remote credentials require HTTPS and never enter a query or Origin header", async (t) => {
  const previous = process.env.DOKPLOY_URL;
  t.after(() => { process.env.DOKPLOY_URL = previous; });
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected fetch"); });
  for (const [index, endpoint] of [
    "http://remote.test", "https://user:private@remote.test", "https://remote.test/?key=private",
  ].entries()) {
    process.env.DOKPLOY_URL = endpoint;
    const { request } = await import(`../dist/dokploy.js?bad-endpoint=${index}`);
    await assert.rejects(request("project.all"), (error) => /HTTPS/.test(error.message) && !error.message.includes("private"));
  }
  assert.equal(fetch.mock.callCount(), 0);
});
