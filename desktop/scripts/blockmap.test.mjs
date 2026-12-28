import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { load } from "js-yaml";
import { refreshWindowsUpdate } from "./refresh-windows-update.mjs";

const version = "1.1.0";
const exe = `Switchyard-Setup-${version}.exe`;
const feed = `version: ${version}
files:
  - url: ${exe}
    sha512: old
    size: 3
path: ${exe}
sha512: old
releaseNotes: 'size: 3'
`;

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "switchyard-update-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "latest.yml"), feed);
  await writeFile(join(dir, exe + ".blockmap"), "old map");
  return dir;
}

test("post-signing metadata and blockmap cover the final Windows installer without modifying it", async (t) => {
  const dir = await fixture(t);
  const bytes = Buffer.alloc(100_000, 0x42);
  await writeFile(join(dir, exe), bytes);
  await refreshWindowsUpdate(dir, version);

  assert.deepEqual(await readFile(join(dir, exe)), bytes);
  const updated = load(await readFile(join(dir, "latest.yml"), "utf8"));
  const sha512 = createHash("sha512").update(bytes).digest("base64");
  assert.equal(updated.sha512, sha512);
  assert.deepEqual(updated.files, [{ url: exe, sha512, size: bytes.length }]);
  assert.equal(updated.releaseNotes, "size: 3");
  const map = JSON.parse(gunzipSync(await readFile(join(dir, exe + ".blockmap"))));
  assert.equal(map.version, "2");
  const { sizes, checksums } = map.files[0];
  assert.equal(sizes.length, checksums.length);
  assert.equal(sizes.reduce((total, size) => total + size, 0), bytes.length);
});

test("a stale release feed fails before rewriting metadata", async (t) => {
  const dir = await fixture(t);
  await assert.rejects(refreshWindowsUpdate(dir, "1.2.0"), /Expected latest.yml/);
  assert.equal(await readFile(join(dir, "latest.yml"), "utf8"), feed);
  assert.equal(await readFile(join(dir, exe + ".blockmap"), "utf8"), "old map");
});

test("signing a beta refreshes only beta.yml and its own blockmap", async (t) => {
  const dir = await fixture(t);
  const beta = "1.2.1-beta.1";
  const name = "Switchyard-Setup-" + beta + ".exe";
  const bytes = Buffer.alloc(123_456, 0x42);
  await writeFile(join(dir, name), bytes);
  await writeFile(join(dir, "beta.yml"), feed.replaceAll(version, beta));
  await refreshWindowsUpdate(dir, beta);

  const updated = load(await readFile(join(dir, "beta.yml"), "utf8"));
  const sha512 = createHash("sha512").update(bytes).digest("base64");
  assert.equal(updated.sha512, sha512);
  assert.deepEqual(updated.files, [{ url: name, sha512, size: bytes.length }]);
  const map = JSON.parse(gunzipSync(await readFile(join(dir, name + ".blockmap"))));
  assert.equal(map.files[0].sizes.reduce((total, size) => total + size, 0), bytes.length);
  assert.equal(await readFile(join(dir, "latest.yml"), "utf8"), feed);
  assert.equal(await readFile(join(dir, exe + ".blockmap"), "utf8"), "old map");
});
