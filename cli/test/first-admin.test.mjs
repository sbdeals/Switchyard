import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { connectDokployClient, ensureAdmin, generatePassword, isStrongPassword, isValidEmail, sessionPath } from "../dist/lib.js";

// Dokploy's own rule for the password of a new account, since 0.31.5.
const dokploysRule = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;
// Switchyard 0.2.0 generated passwords like this one.
const oldPassword = "kT7mWq2ZrB8vNs4XcD6hJp3F";
const email = "admin@example.test";

/** Answers like Dokploy, which checks a new password before it looks for an admin. */
function dokploy(t, account = null) {
  const state = { account, answerGetsLost: false, tellsAboutAdmin: true };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.endsWith("/api/trpc/settings.isAdminPresent")) {
      return state.tellsAboutAdmin ? Response.json({ result: { data: { json: !!state.account } } }) : new Response("", { status: 404 });
    }
    const { email, password } = JSON.parse(init.body);
    const refuse = (status, message) => Response.json({ message }, { status });
    if (!isValidEmail(email)) return refuse(400, "[body.email] Invalid email address");
    if (url.endsWith("/sign-in/email")) {
      if (state.account?.email !== email || state.account.password !== password) return refuse(401, "Invalid email or password");
      if (state.account.twoFactor) {
        return Response.json({ twoFactorRedirect: true }, { headers: {
          "set-cookie": "better-auth.session_token=; Max-Age=0; Path=/, better-auth.two_factor=a.b; Max-Age=600; Path=/",
        } });
      }
      return new Response("{}", { headers: { "set-cookie": "session=one; Max-Age=3600; Path=/" } });
    }
    assert.ok(url.endsWith("/sign-up/email"));
    if (!dokploysRule.test(password)) return refuse(400, "Password must be at least 8 characters and include …");
    if (state.account) return refuse(400, "Admin is already created");
    state.account = { email, password };
    if (state.answerGetsLost) throw new TypeError("fetch failed");
    return Response.json({});
  });
  return state;
}

async function setup(t, adminPassword, given = false) {
  const folder = await mkdtemp(join(tmpdir(), "switchyard-admin-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, "config.json");
  const cfg = { adminName: "Admin", adminEmail: email, adminPassword };
  const output = t.mock.method(process.stdout, "write", () => true);
  return {
    cfg,
    path,
    output: () => output.mock.calls.map((call) => String(call.arguments[0])).join(""),
    stored: async () => JSON.parse(await readFile(path, "utf8")),
    signIn: (from = cfg) => ensureAdmin(from, "http://localhost:3000", false, path, given),
  };
}

test("generated passwords and the check follow Dokploy's rule", () => {
  for (let i = 0; i < 2000; i++) assert.match(generatePassword(), dokploysRule);
  for (const password of [oldPassword, "", "Aa1_", "aa1_aaaa", "AA1_AAAA", "Aaa_aaaa", "Aa1aaaaa", "Aa1_aaaa", "Aa1 aaaa", "Aä1aaaaa"]) {
    assert.equal(isStrongPassword(password), dokploysRule.test(password), password);
  }
});

test("a new Dokploy gets its admin with a generated password, and two minutes for it", async (t) => {
  const state = dokploy(t);
  const { cfg, signIn } = await setup(t, generatePassword());
  const limit = t.mock.method(AbortSignal, "timeout");
  await signIn();
  assert.deepEqual(state.account, { email, password: cfg.adminPassword });
  // Dokploy looks up its own address first. That takes 80 seconds where outside DNS is blocked.
  assert.equal(limit.mock.calls.at(-1).arguments[0], 120_000);
});

test("an install that was left without an admin gets one, with a new password", async (t) => {
  const state = dokploy(t);
  const { cfg, signIn, stored, output } = await setup(t, oldPassword);
  await signIn();
  assert.notEqual(cfg.adminPassword, oldPassword);
  assert.deepEqual(state.account, { email, password: cfg.adminPassword });
  assert.equal((await stored()).adminPassword, cfg.adminPassword);
  assert.ok(output().includes(cfg.adminPassword));
});

test("the new password is stored and shown even if Dokploy's answer gets lost", async (t) => {
  const state = dokploy(t);
  const { signIn, stored, output } = await setup(t, oldPassword);
  state.answerGetsLost = true;
  await assert.rejects(signIn(), /stopped answering during registration/);
  const next = await stored();
  assert.ok(output().includes(next.adminPassword));
  await signIn(next);
  assert.deepEqual(state.account, { email, password: next.adminPassword });
});

test("an existing admin keeps an old password that Dokploy would refuse today", async (t) => {
  const state = dokploy(t, { email, password: oldPassword });
  const { cfg, signIn } = await setup(t, oldPassword);
  await signIn();
  assert.equal(cfg.adminPassword, oldPassword);
  assert.equal(state.account.password, oldPassword);
});

// The stored password can be the only copy of one that works, for example with
// another email. So nothing may write to the file, not even for a moment.
for (const password of [oldPassword, "Not-the-right-1"]) {
  for (const tellsAboutAdmin of [true, false]) {
    test(`the wrong password ${password} changes nothing for an existing admin${tellsAboutAdmin ? "" : ", also if Dokploy doesn't say that there is one"}`, async (t) => {
      const state = dokploy(t, { email, password: "Someone-elses-1" });
      state.tellsAboutAdmin = tellsAboutAdmin;
      const { cfg, signIn, stored } = await setup(t, password);
      await assert.rejects(signIn(), /already has an admin/);
      assert.equal(cfg.adminPassword, password);
      await assert.rejects(stored(), { code: "ENOENT" });
      assert.equal(state.account.password, "Someone-elses-1");
    });
  }
}

test("an account of one's own is stored before Dokploy creates it, so it can't get a second one", async (t) => {
  const state = dokploy(t);
  const { cfg, signIn, stored } = await setup(t, "My-own-1", true);
  cfg.adminEmail = "me@example.test";
  state.answerGetsLost = true;
  await assert.rejects(signIn(), /stopped answering during registration/);
  const next = await stored();
  assert.deepEqual([next.adminEmail, next.adminPassword], ["me@example.test", "My-own-1"]);
});

test("an email address that Dokploy refuses is named, and a good password stays", async (t) => {
  const state = dokploy(t);
  const { cfg, signIn } = await setup(t, "Good-one-1");
  cfg.adminEmail = "admin@localhost";
  await assert.rejects(signIn(), /didn't create an account for admin@localhost \(HTTP 400\)\. Check the email address/);
  assert.equal(cfg.adminPassword, "Good-one-1");
  assert.equal(state.account, null);
});

test("two-factor setup continues in the dashboard without creating an account or caching a challenge", async (t) => {
  const { account } = dokploy(t, { email, password: "Good-one-1" });
  const { signIn, stored, path, output } = await setup(t, "Good-one-1");
  assert.equal(await signIn(), "ok");
  assert.match(await readFile(sessionPath(path), "utf8"), /session=one/);
  account.twoFactor = true;
  assert.equal(await signIn(), "two-factor");
  assert.match(output(), /Continue in the dashboard/);
  assert.doesNotMatch(output(), /two_factor=|Turn it off/);
  await assert.rejects(readFile(sessionPath(path)), { code: "ENOENT" });
  await assert.rejects(stored(), { code: "ENOENT" });
  await assert.rejects(connectDokployClient({ base: "http://localhost:3000", email, password: "Good-one-1", configPath: path }), { reason: "two-factor" });
  account.password = "Another-1";
  await assert.rejects(signIn(), /already has an admin/);
});

test("a password from --password is never replaced, and the message says what Dokploy wants", async (t) => {
  const state = dokploy(t);
  const { cfg, signIn } = await setup(t, "tooweak1", true);
  await assert.rejects(signIn(), /didn't create an account for admin@example\.test \(HTTP 400\)\. Check the email address, and pass a password with at least 8 characters, including a capital letter/);
  assert.equal(cfg.adminPassword, "tooweak1");
  assert.equal(state.account, null);
});
