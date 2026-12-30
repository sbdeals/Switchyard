import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./peer-backup.mjs", import.meta.url));
const digest = data => createHash("sha256").update(data).digest("hex");
function run(ok, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 15000 });
  assert.ifError(result.error);
  assert.equal(result.status, ok ? 0 : 1, result.stderr || result.stdout);
  if (ok) return JSON.parse(result.stdout);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Peer backup failed/);
}

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "switchyard-peer-"));
  t.after(() => {
    assert.equal(dirname(realpathSync(root)), realpathSync(tmpdir()));
    assert.match(basename(root), /^switchyard-peer-/);
    rmSync(root, { recursive: true, force: true });
  });
  const key = join(root, "private.key"), out = join(root, "versions"), to = join(root, "new");
  const file = join(root, "sample.db");
  mkdirSync(out);
  writeFileSync(file, "disposable test snapshot");
  assert.deepEqual(run(true, "keygen", "--key-file", key), { generated: true });
  const call = (ok, ...args) => run(ok, ...args, "--key-file", key);
  const create = (ok = true, src = file, ...args) => call(ok, "create", "--approved-snapshot", src,
    "--out", out, ...(src === file && !args.length ? ["--sha256", digest(readFileSync(file))] : args));
  const restore = (ok, archive, target = to) => call(ok, "restore", "--archive", archive, "--to", target);
  return { root, key, out, to, file, call, create, restore };
}

test("versions round-trip across a file copy with an independently stored key", t => {
  const { root, key, out, file, to, call, create, restore } = fixture(t);
  const first = create(), original = readFileSync(first.archive);
  assert.equal(first.sha256, digest(original));
  assert.equal(first.files, 1);
  assert.equal(original.includes(basename(file)), false);
  assert.equal(original.includes(readFileSync(file)), false);
  assert.equal(original.includes(readFileSync(key, "utf8").trim()), false);
  const data = randomBytes(2 * 1024 * 1024 + 13);
  writeFileSync(file, data);
  const second = create();
  assert.equal(readdirSync(out).length, 2);
  assert.deepEqual(readFileSync(first.archive), original);
  assert.equal(second.bytes, data.length);
  const copied = join(root, basename(second.archive));
  writeFileSync(copied, readFileSync(second.archive));
  assert.equal(call(true, "verify", "--archive", copied).sha256, second.sha256);
  const empty = join(root, "empty");
  mkdirSync(empty);
  restore(false, copied, empty);
  assert.deepEqual(readdirSync(empty), []);
  restore(true, copied);
  restore(false, first.archive);
  assert.deepEqual(readFileSync(join(to, basename(file))), data);
  call(false, "keygen");
  restore(true, first.archive, join(root, "older"));
  assert.equal(readFileSync(join(root, "older", basename(file)), "utf8"), "disposable test snapshot");
  const bytes = readFileSync(copied);
  const offset = 8 + 28 + bytes.readUInt32BE(4), length = 1024 * 1024 + 28;
  // Copy a genuine record over another one without changing either tag.
  bytes.copy(bytes, offset, offset + length, offset + length * 2);
  writeFileSync(copied, bytes);
  call(false, "verify", "--archive", copied);
});

test("damaged, truncated, appended, renamed and wrong-key archives never restore", t => {
  const { root, key, to, call, create, restore } = fixture(t);
  const { archive } = create(), original = readFileSync(archive);
  const renamed = join(root, "renamed.syp");
  writeFileSync(renamed, original);
  restore(false, renamed);
  for (const offset of [0, 8, 20, original.length - 17, original.length - 1]) {
    const changed = Buffer.from(original);
    changed[offset] ^= 1;
    writeFileSync(archive, changed);
    call(false, "verify", "--archive", archive);
    restore(false, archive);
  }
  for (const damaged of [original.subarray(0, 5), original.subarray(0, -1), Buffer.concat([original, Buffer.alloc(1)])]) {
    writeFileSync(archive, damaged);
    restore(false, archive);
  }
  writeFileSync(archive, original);
  writeFileSync(key, randomBytes(32).toString("hex"));
  restore(false, archive);
  assert.equal(existsSync(to), false);
});

test("only approved, checksummed dashboard copies are accepted", t => {
  const { root, out, to, create, restore } = fixture(t);
  const id = "2026-12-30T12-00-00Z", dir = join(root, id);
  mkdirSync(dir);
  mkdirSync(join(dir, "volumes"));
  mkdirSync(join(dir, "secrets"));
  const payload = "volumes/test.1.tar";
  const put = (name, data) => writeFileSync(join(dir, name), data);
  const parts = "volume\ttest\ttest\t5\t0\n";
  put("about.tsv", "finished\t100\nmissing\t0\n");
  put("parts.tsv", parts);
  put("restore.sh", "exit 123\n");
  put("SHA256SUMS", digest(parts) + "  parts.tsv\n" + digest("abcde") + "  " + payload + "\n");
  put(payload, "abcde");
  put("tested.tsv", "failed\t101\t0\t0\t0\t\t\n");
  create(false, dir);
  put("tested.tsv", "ok\t99\t0\t0\t0\t\t\n");
  create(false, dir);
  put("tested.tsv", "ok\t101\t0\t0\t0\t\t\n");
  put("parts.tsv", "missing\ttest\n");
  create(false, dir);
  put("parts.tsv", parts);
  put(payload, "wrong");
  create(false, dir);
  unlinkSync(join(dir, payload));
  create(false, dir);
  put(payload, "abcde");
  put("extra", "not approved");
  create(false, dir);
  unlinkSync(join(dir, "extra"));
  assert.deepEqual(readdirSync(out), []);
  const version = create(true, dir);
  restore(true, version.archive);
  assert.equal(readFileSync(join(to, id, payload), "utf8"), "abcde");
  assert.equal(readFileSync(join(to, id, "restore.sh"), "utf8"), "exit 123\n");
  assert.deepEqual(readdirSync(join(to, id, "secrets")), []);
});

test("no implicit source, links, wrong checksums or output overlapping the recovery key", t => {
  const { root, file, key, out, call, create, restore } = fixture(t);
  const expected = digest(readFileSync(file));
  call(false, "create", "--out", out, "--sha256", expected);
  call(false, "create", "--out", out, "--approved-snapshot", file);
  call(false, "create", "--out", root, "--approved-snapshot", file, "--sha256", expected);
  create(false, file, "--sha256", "0".repeat(64));
  create(false, key, "--sha256", digest(readFileSync(key)));
  const alias = join(root, "alias");
  linkSync(file, alias);
  create(false, alias, "--sha256", expected);
  unlinkSync(alias);
  symlinkSync(out, alias, process.platform === "win32" ? "junction" : "dir");
  call(false, "create", "--out", alias, "--approved-snapshot", file, "--sha256", expected);
  create(false, alias);
  const { archive } = create();
  restore(false, archive, join(alias, "child"));
  assert.deepEqual(readdirSync(out), [basename(archive)]);
  if (process.platform !== "win32") {
    const link = join(root, "sample.link");
    symlinkSync(file, link);
    create(false, link, "--sha256", expected);
    create(false, "/dev/null", "--sha256", expected);
  }
});

test("authenticated hostile manifests cannot escape the destination or alias a file", t => {
  const { root, key, to, restore } = fixture(t);
  const archive = join(root, "hostile.syp");
  // Simulate a peer with the key. All bytes are authenticated, including the hostile path.
  const record = (data, index) => {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(readFileSync(key, "utf8").trim(), "hex"), nonce);
    cipher.setAAD(Buffer.from("SYP1 hostile.syp " + index));
    return Buffer.concat([nonce, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  };
  const attempts = ["../escape", "..\\escape", "C:/escape", "/escape", "file:ads", "NUL.txt", "x.", "x "]
    .map(path => [{ path, size: 1 }]);
  attempts.push([{ path: "copy", size: null }, { path: "copy/X", size: 0 }, { path: "copy/x", size: 1 }]);
  for (const entries of attempts) {
    const manifest = Buffer.from(JSON.stringify(entries));
    const header = Buffer.from("SYP1xxxx");
    header.writeUInt32BE(manifest.length, 4);
    writeFileSync(archive, Buffer.concat([header, record(manifest, 0), record(Buffer.from("x"), 1)]));
    restore(false, archive);
    assert.equal(existsSync(to), false);
    assert.equal(existsSync(join(root, "escape")), false);
  }
});
