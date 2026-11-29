import assert from "node:assert/strict";
import { chmod, lstat, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { connectDokployClient, DokployAuthError, sessionPath, signInProbe } from "../dist/lib.js";

const base = "http://localhost:3000";
const email = "admin@example.test";
const password = "never-include-this-password-in-errors";

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "switchyard-session-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { base, email, password, configPath: join(directory, "config.json") };
}

function signedIn(cookie = "session=first; HttpOnly; Max-Age=3600; Path=/") {
  return new Response("{}", { headers: { "set-cookie": cookie } });
}

test("three fresh clients reuse one owner-only session, without persisting the password", async (t) => {
  const options = await fixture(t);
  let signins = 0;
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.redirect, "manual");
    assert.equal(init.headers.Origin, base);
    if (url.endsWith("/auth/sign-in/email")) {
      signins++;
      assert.deepEqual(JSON.parse(init.body), { email, password });
      return signedIn();
    }
    requests++;
    assert.equal(init.headers.Cookie, "session=first");
    return Response.json([{ projectId: "project" }]);
  });
  for (let i = 0; i < 3; i++) {
    const client = await connectDokployClient(options);
    assert.deepEqual(await client.request("project.all"), [{ projectId: "project" }]);
  }
  assert.equal(signins, 1);
  assert.equal(requests, 3);
  const path = sessionPath(options.configPath);
  const file = await readFile(path, "utf8");
  assert.ok(!file.includes(password));
  const cached = JSON.parse(file);
  assert.equal(cached.email, email);
  assert.ok(cached.expiresAt > Date.now());
  if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test("a valid cached session also works when only the password is absent", async (t) => {
  const options = await fixture(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => signedIn());
  await connectDokployClient(options);
  await connectDokployClient({ ...options, password: "" });
  assert.equal(fetch.mock.callCount(), 1);
});

test("missing credentials fail before making a request", async (t) => {
  const options = await fixture(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected fetch"); });
  await assert.rejects(connectDokployClient({ ...options, password: "" }), /Not logged in: no Dokploy credentials/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("expired caches renew and Max-Age takes precedence over Expires", async (t) => {
  const options = await fixture(t);
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const fetch = t.mock.method(globalThis, "fetch", async () => signedIn("session=fresh; Expires=Wed, 01 Jan 2020 00:00:00 GMT; Max-Age=120"));
  await connectDokployClient(options);
  const path = sessionPath(options.configPath);
  const session = JSON.parse(await readFile(path, "utf8"));
  assert.equal(session.expiresAt, now + 120_000);
  await writeFile(path, JSON.stringify({ ...session, expiresAt: now - 1 }));
  await connectDokployClient(options);
  assert.equal(fetch.mock.callCount(), 2);
});

test("cookie parsing handles comma dates, removed cookies, and a finite default expiry", async (t) => {
  const options = await fixture(t);
  const future = new Date(Date.now() + 86400_000).toUTCString();
  const fetch = t.mock.method(globalThis, "fetch", async () => signedIn(`session=first; Expires=${future}; HttpOnly, deleted=gone; Max-Age=0, csrf=second; Path=/`));
  await connectDokployClient(options);
  const path = sessionPath(options.configPath);
  let session = JSON.parse(await readFile(path, "utf8"));
  assert.equal(session.cookie, "session=first; csrf=second");
  assert.equal(session.expiresAt, Date.parse(future));
  await rm(path);
  fetch.mock.mockImplementation(async () => signedIn("session=fallback; HttpOnly"));
  await connectDokployClient(options);
  session = JSON.parse(await readFile(path, "utf8"));
  assert.ok(session.expiresAt > Date.now() + 3590_000);
  assert.ok(session.expiresAt <= Date.now() + 3600_000);
});

test("cache identity is scoped to the configured URL and email", async (t) => {
  const options = await fixture(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => signedIn());
  await connectDokployClient(options);
  await connectDokployClient({ ...options, base: "http://localhost:4000" });
  await connectDokployClient({ ...options, email: "other@example.test" });
  assert.equal(fetch.mock.callCount(), 3);
});

test("malformed and shared session files are replaced with 0600 caches", async (t) => {
  const options = await fixture(t);
  const path = sessionPath(options.configPath);
  await writeFile(path, "invalid json", { mode: 0o600 });
  const fetch = t.mock.method(globalThis, "fetch", async () => signedIn());
  await connectDokployClient(options);
  if (process.platform !== "win32") {
    await chmod(path, 0o644);
    await connectDokployClient(options);
    assert.equal(fetch.mock.callCount(), 2);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  }
});

test("session reads do not follow symlinks and writes leave the target untouched", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlink permissions");
  const options = await fixture(t);
  const path = sessionPath(options.configPath);
  const target = `${path}.target`;
  await writeFile(target, "do not change", { mode: 0o600 });
  await symlink(target, path);
  t.mock.method(globalThis, "fetch", async () => signedIn());
  await connectDokployClient(options);
  assert.equal(await readFile(target, "utf8"), "do not change");
  assert.equal((await lstat(path)).isSymbolicLink(), false);
});

test("a JSON request refreshes an expired server session on 401 and retries once", async (t) => {
  const options = await fixture(t);
  let signins = 0;
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.endsWith("/auth/sign-in/email")) return signedIn(`session=${++signins}; Max-Age=3600`);
    requests++;
    if (requests === 1) {
      assert.equal(init.headers.Cookie, "session=1");
      return new Response("expired", { status: 401 });
    }
    assert.equal(init.headers.Cookie, "session=2");
    return Response.json({ ok: true });
  });
  const client = await connectDokployClient(options);
  assert.deepEqual(await client.request("project.all"), { ok: true });
  assert.equal(signins, 2);
  assert.equal(requests, 2);
  assert.equal(JSON.parse(await readFile(sessionPath(options.configPath), "utf8")).cookie, "session=2");
});

test("repeated 401 responses stop after one retry and discard the rejected cache", async (t) => {
  const options = await fixture(t);
  let signins = 0;
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.endsWith("/auth/sign-in/email")) { signins++; return signedIn(); }
    requests++;
    return new Response("expired", { status: 401 });
  });
  const client = await connectDokployClient(options);
  await assert.rejects(client.request("project.all"), (error) => error instanceof DokployAuthError && error.reason === "session");
  await assert.rejects(client.request("project.all"), /rejected the renewed session/);
  assert.equal(signins, 2);
  assert.equal(requests, 2);
  await assert.rejects(readFile(sessionPath(options.configPath)), { code: "ENOENT" });
});

test("permission errors and API rate limits never trigger sign-in again", async (t) => {
  const options = await fixture(t);
  let signins = 0;
  let status = 403;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.endsWith("/auth/sign-in/email")) { signins++; return signedIn(); }
    return new Response("denied", { status, headers: { "retry-after": "12" } });
  });
  const client = await connectDokployClient(options);
  await assert.rejects(client.request("project.all"), /403/);
  status = 429;
  await assert.rejects(client.request("project.all"), /rate limiting requests; retry in 12 s/);
  assert.equal(signins, 1);
});

test("upload authentication refresh resends the archive once with the renewed cookie", async (t) => {
  const options = await fixture(t);
  const archive = Uint8Array.from([80, 75, 3, 4]);
  let signins = 0;
  let uploads = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.endsWith("/auth/sign-in/email")) return signedIn(`session=${++signins}; Max-Age=3600`);
    uploads++;
    assert.equal(init.headers.Cookie, `session=${uploads}`);
    assert.deepEqual(new Uint8Array(await init.body.get("zip").arrayBuffer()), archive);
    return new Response("true", { status: uploads === 1 ? 401 : 200 });
  });
  const client = await connectDokployClient(options);
  await client.upload("application", archive);
  assert.equal(signins, 2);
  assert.equal(uploads, 2);
});

test("sign-in 401 and 403 mean wrong credentials and do not expose response bodies", async (t) => {
  const options = await fixture(t);
  for (const status of [401, 403]) {
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(password, { status }));
    await assert.rejects(connectDokployClient(options), (error) => {
      assert.ok(error instanceof DokployAuthError);
      assert.equal(error.reason, "invalid");
      assert.match(error.message, /rejected the configured credentials/);
      assert.ok(!error.message.includes(password));
      return true;
    });
    fetch.mock.restore();
  }
});

test("sign-in 429 honors both Retry-After forms and provides a fallback", async (t) => {
  const options = await fixture(t);
  const now = Date.parse("2026-11-29T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  for (const [value, seconds] of [["18", 18], ["Sun, 29 Nov 2026 12:00:45 GMT", 45], ["nonsense", 60]]) {
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(password, { status: 429, headers: { "retry-after": value } }));
    await assert.rejects(connectDokployClient(options), {
      message: `Dokploy is rate limiting sign-ins; retry in ${seconds} s`,
    });
    fetch.mock.restore();
  }
});

test("a failed refresh is not retried by subsequent operations on the same client", async (t) => {
  const options = await fixture(t);
  let signins = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.endsWith("/auth/sign-in/email")) {
      if (++signins === 1) return signedIn();
      return new Response("slow down", { status: 429, headers: { "retry-after": "60" } });
    }
    return new Response("expired", { status: 401 });
  });
  const client = await connectDokployClient(options);
  await assert.rejects(client.request("project.all"), /rate limiting sign-ins/);
  await assert.rejects(client.request("project.all"), /rate limiting sign-ins/);
  assert.equal(signins, 2);
});

test("unavailable sign-in and request endpoints are distinguished from rejected credentials", async (t) => {
  const options = await fixture(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new TypeError("fetch failed"); });
  await assert.rejects(connectDokployClient(options), (error) => error.reason === "unreachable" && /Cannot reach Dokploy/.test(error.message));
  fetch.mock.mockImplementation(async () => new Response(password, { status: 503 }));
  await assert.rejects(connectDokployClient(options), /sign-in is unavailable.*503/);
  fetch.mock.mockImplementation(async () => signedIn());
  const client = await connectDokployClient(options);
  fetch.mock.mockImplementation(async () => new Response(password, { status: 502 }));
  await assert.rejects(client.request("project.all"), /Dokploy is unavailable.*502/);
});

test("up probes reuse cached cookies, verify authentication, and retain rate-limit diagnostics", async (t) => {
  const options = await fixture(t);
  let signins = 0;
  let probes = 0;
  const fetch = t.mock.method(globalThis, "fetch", async (url) => {
    if (url.endsWith("/auth/sign-in/email")) { signins++; return signedIn(); }
    assert.equal(url, `${base}/api/project.all`);
    probes++;
    return Response.json([]);
  });
  assert.equal(await signInProbe(base, email, password, options.configPath), "ok");
  assert.equal(await signInProbe(base, email, password, options.configPath), "ok");
  assert.equal(signins, 1);
  assert.equal(probes, 2);
  await rm(sessionPath(options.configPath));
  fetch.mock.mockImplementation(async () => new Response("limited", { status: 429, headers: { "retry-after": "9" } }));
  await assert.rejects(signInProbe(base, email, password, options.configPath), /rate limiting sign-ins; retry in 9 s/);
  fetch.mock.mockImplementation(async () => new Response("invalid", { status: 403 }));
  assert.equal(await signInProbe(base, email, password, options.configPath), "invalid");
  fetch.mock.mockImplementation(async () => new Response("down", { status: 503 }));
  assert.equal(await signInProbe(base, email, password, options.configPath), "unreachable");
});

test("custom URL path uses the URL origin for CSRF and normalizes trailing slashes", async (t) => {
  const options = await fixture(t);
  const fetch = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, `${base}/dokploy/api/auth/sign-in/email`);
    assert.equal(init.headers.Origin, base);
    return signedIn();
  });
  await connectDokployClient({ ...options, base: `${base}/dokploy/` });
  await connectDokployClient({ ...options, base: `${base}/dokploy` });
  assert.equal(fetch.mock.callCount(), 1);
});
