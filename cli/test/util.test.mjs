import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { generatePassword, isValidEmail, parseJsonLines, parsePort, sha256 } from "../dist/lib.js";

test("generatePassword: long, URL-safe, non-repeating", () => {
  const pw = generatePassword();
  assert.ok(pw.length >= 20);
  assert.match(pw, /^[A-Za-z2-9_]+$/);
  assert.notEqual(generatePassword(), generatePassword());
});

test("isValidEmail", () => {
  assert.ok(isValidEmail("a@b.co"));
  assert.ok(isValidEmail("first.o'last+tag@mail.example.com"));
  assert.ok(!isValidEmail("nope"));
  // Dokploy refuses these too.
  for (const email of ["a b@c.de", "admin@localhost", "admin@192.168.1.10", "jörg@example.com", "a..b@example.com", "me@example.c", "me@"]) {
    assert.ok(!isValidEmail(email), email);
  }
});

test("sha256 preserves UTF-8 fingerprints from existing Docker labels", () => {
  assert.equal(sha256("東京\r\n🚀\n"), "e9b1e4e68d6f2a8264088f2b0a2d54f66b42fe36fa2ddf2017e7cc36a95530d0");
  assert.equal(sha256("x"), sha256("x"));
  assert.notEqual(sha256("x"), sha256("y"));
});

test("parsePort validates", () => {
  assert.equal(parsePort("3000"), 3000);
  assert.throws(() => parsePort("0"));
  assert.throws(() => parsePort("70000"));
  assert.throws(() => parsePort("abc"));
});

test("parseJsonLines handles docker NDJSON output", () => {
  const rows = parseJsonLines('{"Name":"a","Replicas":"1/1"}\r\n{"Name":"b","Replicas":"0/1"}\n\n');
  assert.equal(rows.length, 2);
  assert.equal(rows[1].Replicas, "0/1");
});

test("an error that names a command says how to run it without an installed CLI", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "cli-npx-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const viaNpx of [true, false]) {
    const { status, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), "variables", "list"], {
      cwd: directory, encoding: "utf8",
      env: { ...process.env, npm_command: viaNpx ? "exec" : "test", SWITCHYARD_CONFIG: join(directory, "config.json") },
    });
    assert.equal(status, 1);
    assert.match(stderr, /`switchyard config set`/);
    assert.equal(stderr.includes("type `npx switchyard-cli@latest`"), viaNpx);
  }
});
