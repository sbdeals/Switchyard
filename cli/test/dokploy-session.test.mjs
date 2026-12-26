import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
  if (process.platform !== "win32") await chmod(sessionPath(options.configPath), 0o400);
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
  for (const [value, seconds] of [["18", 18], ["Sun, 29 Nov 2026 12:00:45 GMT", 45], ["nonsense", 60], ["-1", 60], ["1".repeat(320), 60]]) {
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(password, { status: 429, headers: { "retry-after": value } }));
    await assert.rejects(connectDokployClient(options), {
      message: `Dokploy is rate limiting sign-ins; retry in ${seconds} s`,
    });
    fetch.mock.restore();
  }
});

test("Dokploy's x-retry-after bounds the retry and reported wait even for malformed headers", async (t) => {
  const options = await fixture(t);
  const waits = [];
  t.mock.method(globalThis, "setTimeout", (done, ms) => { waits.push(ms); setImmediate(done); });
  t.mock.method(console, "error", () => {});
  for (const [header, seconds, delay] of [
    ["NaN", 10, 11], ["", 10, 11], ["Infinity", 10, 11], ["1".repeat(320), 10, 11],
    ["-10", 1, 1], ["0", 1, 1], ["4.2", 5, 6], ["999999999", 30, null],
  ]) {
    const fetch = t.mock.method(globalThis, "fetch", async () =>
      new Response(null, { status: 429, headers: { "x-retry-after": header } }));
    await assert.rejects(signInProbe(base, email, password, options.configPath), {
      reason: "rate-limit", retryAfterSeconds: seconds,
    });
    assert.deepEqual(waits.splice(0), delay === null ? [] : [delay * 1000], header);
    assert.equal(fetch.mock.callCount(), delay === null ? 1 : 2);
    fetch.mock.restore();
  }
});

test("a short sign-in limit is waited out once", async (t) => {
  const options = await fixture(t);
  // The header that Dokploy itself sends.
  const limited = (seconds) => new Response("{}", { status: 429, headers: { "x-retry-after": String(seconds) } });
  let signins = 0;
  const fetch = t.mock.method(globalThis, "fetch", async () => ++signins === 1 ? limited(0) : signedIn());
  const said = t.mock.method(console, "error", () => {});
  const start = performance.now();
  await connectDokployClient(options);
  assert.equal(signins, 2);
  assert.ok(performance.now() - start > 900, "it didn't wait");
  assert.match(said.mock.calls[0].arguments[0], /Trying again in 1 s/);

  signins = 0;
  fetch.mock.mockImplementation(async () => { signins++; return limited(0); });
  await assert.rejects(signInProbe(base, email, password, options.configPath), /rate limiting sign-ins; retry in 1 s/);
  assert.equal(signins, 2);

  signins = 0;
  fetch.mock.mockImplementation(async () => { signins++; return limited(16); });
  await assert.rejects(signInProbe(base, email, password, options.configPath), /rate limiting sign-ins; retry in 16 s/);
  assert.equal(signins, 1, "a longer limit is reported at once");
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

test("up verifies the actual dashboard credentials and shares its session with subsequent clients", async (t) => {
  const options = await fixture(t);
  let signins = 0;
  let probes = 0;
  const fetch = t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.endsWith("/auth/sign-in/email")) {
      signins++;
      return JSON.parse(init.body).password === password ? signedIn() : new Response("invalid", { status: 401 });
    }
    assert.equal(url, `${base}/api/project.all`);
    assert.equal(init.headers.Cookie, "session=first");
    probes++;
    return Response.json([]);
  });
  assert.equal(await signInProbe(base, email, password, options.configPath), "ok");
  await (await connectDokployClient(options)).request("project.all");
  assert.equal(signins, 1);
  assert.equal(probes, 1);
  assert.equal(await signInProbe(base, email, "changed-password", options.configPath), "invalid");
  assert.equal(signins, 2);
  // A live cookie also cannot vouch for a password rotated on the server.
  fetch.mock.mockImplementation(async () => new Response("invalid", { status: 403 }));
  assert.equal(await signInProbe(base, email, password, options.configPath), "invalid");
  fetch.mock.mockImplementation(async () => new Response("limited", { status: 429, headers: { "retry-after": "29" } }));
  await assert.rejects(signInProbe(base, email, password, options.configPath), /rate limiting sign-ins; retry in 29 s/);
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

test("concurrent CLI processes share one sign-in, including after an abandoned lock", async (t) => {
  const options = await fixture(t);
  const directory = dirname(options.configPath);
  const lock = join(directory, ".config.json.session.json.lock");
  const exited = execFile(process.execPath, ["-e", ""]);
  await once(exited, "exit");
  await mkdir(join(lock, `${exited.pid}-d7b3bf65-1c26-4bc2-8a9c-0883b313d52e`), { recursive: true });
  const run = `
    import { appendFileSync } from "node:fs";
    import { setTimeout } from "node:timers/promises";
    import { connectDokployClient } from ${JSON.stringify(new URL("../dist/lib.js", import.meta.url).href)};
    const options = ${JSON.stringify(options)};
    globalThis.fetch = async () => {
      appendFileSync(options.configPath + ".count", "login\\n");
      await setTimeout(200);
      return new Response("{}", { headers: { "set-cookie": "session=concurrent; Max-Age=3600" } });
    };
    await connectDokployClient(options);
  `;
  const runClients = () => Promise.all(Array.from({ length: 3 }, () => promisify(execFile)(
    process.execPath, ["--input-type=module", "-e", run], { timeout: 5000 },
  )));
  await runClients();
  assert.equal(await readFile(`${options.configPath}.count`, "utf8"), "login\n");
  // Also recover if the holder died after removing its marker but before rmdir.
  await rm(sessionPath(options.configPath));
  await mkdir(lock);
  await runClients();
  assert.equal(await readFile(`${options.configPath}.count`, "utf8"), "login\nlogin\n");
  assert.deepEqual((await readdir(directory)).sort(), ["config.json.count", "config.json.session.json"]);
});

/** Windows says EPERM when a folder is moved onto another one, or is being removed. */
test("a lock that disappears at the same moment, as seen on Windows, doesn't end the sharing", async (t) => {
  for (const [what, call, refusals, shared, code = "EPERM"] of [
    ["another command has just let go of it", "renameSync", 1, true],
    ["another command is just removing it", "lstatSync", 1, true],
    ["another command is just removing its marker", "rmdirSync", 1, true],
    ["another program is just looking at it", "renameSync", 1, true, "EBUSY"],
    ["it's never possible to take one", "renameSync", Infinity, false],
    ["another program never lets go of it", "renameSync", Infinity, false, "EBUSY"],
  ]) {
    await t.test(what, async (t) => {
      const options = await fixture(t);
      const lock = join(dirname(options.configPath), ".config.json.session.json.lock");
      const marker = "2147483646-d7b3bf65-1c26-4bc2-8a9c-0883b313d52e"; // No process has this number.
      if (call !== "renameSync") fs.mkdirSync(join(lock, marker), { recursive: true });
      const original = fs[call];
      let count = 0;
      t.mock.method(fs, call, (path, ...rest) => {
        const about = call === "renameSync" ? rest[0] : path;
        if (String(about).startsWith(lock) && count < refusals) {
          count++;
          fs.rmSync(lock, { recursive: true, force: true });
          throw Object.assign(new Error("operation not permitted"), { code });
        }
        return original(path, ...rest);
      });
      syncBuiltinESMExports();
      t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
      t.mock.method(globalThis, "fetch", async () => signedIn());
      await connectDokployClient(options);
      assert.ok(count >= 1);
      assert.equal(fs.existsSync(sessionPath(options.configPath)), shared);
      assert.deepEqual((await readdir(dirname(options.configPath))).filter((name) => name.startsWith(".")), []);
    });
  }
});

test("a lock that Windows refuses to remove for a moment, or for good, doesn't fail a command that is done", async (t) => {
  for (const [what, folder, refusals, left, code = "EPERM"] of [
    ["another command is reading the folder", /\.lock$/, 1, 0],
    ["another command is reading the marker", /\.lock.+/, 1, 0],
    ["another program is looking at it", /\.lock$/, 1, 0, "EBUSY"],
    ["it stays open", /\.lock$/, Infinity, 1],
  ]) {
    await t.test(what, async (t) => {
      const options = await fixture(t);
      const original = fs.rmdirSync;
      let count = 0;
      t.mock.method(fs, "rmdirSync", (path) => {
        if (folder.test(path) && ++count <= refusals) throw Object.assign(new Error("operation not permitted"), { code });
        return original(path);
      });
      syncBuiltinESMExports();
      t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
      t.mock.method(globalThis, "fetch", async () => signedIn());
      await connectDokployClient(options);
      assert.ok(count >= 1);
      assert.ok(fs.existsSync(sessionPath(options.configPath)));
      const locks = (await readdir(dirname(options.configPath))).filter((name) => name.endsWith(".lock"));
      assert.equal(locks.length, left);
      for (const lock of locks) assert.deepEqual(await readdir(join(dirname(options.configPath), lock)), []); // The next command clears it away.
    });
  }
});

test("concurrent 401s on a client reuse the refresh completed by another request", async (t) => {
  const options = await fixture(t);
  let signins = 0;
  let release;
  let started;
  const slowStarted = new Promise((resolve) => { started = resolve; });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.endsWith("/auth/sign-in/email")) return signedIn(`session=${++signins}; Max-Age=3600`);
    if (init.headers.Cookie === "session=1") {
      if (url.endsWith("slow")) {
        started();
        await new Promise((resolve) => { release = resolve; });
      }
      return new Response("expired", { status: 401 });
    }
    return Response.json(init.headers.Cookie);
  });
  const client = await connectDokployClient(options);
  const slow = client.request("slow");
  await slowStarted;
  assert.equal(await client.request("fast"), "session=2");
  release();
  assert.equal(await slow, "session=2");
  assert.equal(signins, 2);
});

test("a late retry denial for one identity leaves another identity's cache available", async (t) => {
  const options = await fixture(t);
  const other = { ...options, email: "other@example.test" };
  let retry;
  let retried;
  const secondAttempt = new Promise((resolve) => { retried = resolve; });
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.endsWith("/auth/sign-in/email")) return signedIn(`session=${JSON.parse(init.body).email}`);
    if (++requests === 2) {
      retried();
      await new Promise((resolve) => { retry = resolve; });
    }
    return new Response("expired", { status: 401 });
  });
  const first = await connectDokployClient(options);
  const request = first.request("project.all");
  await secondAttempt;
  await connectDokployClient(other);
  retry();
  await assert.rejects(request, /rejected the renewed session/);
  await connectDokployClient({ ...other, password: "" });
});

test("a read-only config mount still allows authenticated operations in memory", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("requires nonroot POSIX permissions");
  const options = await fixture(t);
  const directory = dirname(options.configPath);
  await chmod(directory, 0o500);
  try {
    let signins = 0;
    t.mock.method(globalThis, "fetch", async (url) => {
      if (url.endsWith("/auth/sign-in/email")) { signins++; return signedIn(); }
      return Response.json([]);
    });
    const client = await connectDokployClient(options);
    await client.request("project.all");
    await client.request("project.all");
    assert.equal(signins, 1);
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await chmod(directory, 0o700);
  }
});

test("a FIFO in place of the cache is replaced without opening it as a stream", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX FIFO");
  const options = await fixture(t);
  const path = sessionPath(options.configPath);
  await promisify(execFile)("mkfifo", [path]);
  t.mock.method(globalThis, "fetch", async () => signedIn());
  await connectDokployClient(options);
  assert.ok((await stat(path)).isFile());
});

test("HTTP and JSON parse errors never echo authenticated response data or query parameters", async (t) => {
  const options = await fixture(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => signedIn());
  const client = await connectDokployClient(options);
  for (const status of [200, 403]) {
    fetch.mock.mockImplementation(async () => new Response("private-credential-contents", { status }));
    await assert.rejects(client.request("project.all?private-query"), (error) => /project.all/.test(error.message) && !error.message.includes("private"));
  }
  await assert.rejects(connectDokployClient({ ...options, base: "https://user:private@host.test/" }), (error) =>
    !error.message.includes("private"));
  await assert.rejects(connectDokployClient({ ...options, base: "" }), /endpoint/);
});

test("a byte-heavy log tail is cancelled even when the server omits Content-Length", async (t) => {
  const options = await fixture(t);
  let cancelled = false;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.endsWith("/auth/sign-in/email")) return signedIn();
    return new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024)); },
      cancel() { cancelled = true; },
    }));
  });
  const client = await connectDokployClient(options);
  await assert.rejects(client.request("deployment.readLogs?deploymentId=1"), /exceeds 8 MiB/);
  assert.ok(cancelled);
});
