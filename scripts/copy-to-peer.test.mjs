import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { copyToPeer } from "./copy-to-peer.mjs";

const cli = fileURLToPath(new URL("./peer-backup.mjs", import.meta.url));
const backup = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args]));

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "switchyard-sender-"));
  t.after(() => {
    assert.equal(dirname(realpathSync(root)), realpathSync(tmpdir()));
    assert.match(basename(root), /^switchyard-sender-/);
    rmSync(root, { recursive: true, force: true });
  });
  const home = join(root, "remote"), versions = join(root, "versions");
  const key = join(root, "private.key"), file = join(root, "fixture.db");
  mkdirSync(home);
  mkdirSync(versions);
  backup("keygen", "--key-file", key);
  const data = randomBytes(1024 * 1024 + 100);
  writeFileSync(file, data);
  const create = () => backup("create", "--key-file", key, "--approved-snapshot", file,
    "--sha256", createHash("sha256").update(data).digest("hex"), "--out", versions);
  const args = ["--peer", "test-peer", "--key-file", key];
  const calls = [];
  // Execute the actual remote receiver in an isolated Node child. No SSH or network.
  const connect = (program, options, config) => {
    calls.push({ program, options, config });
    const [, source, args] = /^\S+ -e "([^"]+)" (.+)$/.exec(options.at(-1));
    const guard = "if(require('node:os').homedir()!==process.env.PEER_FIXTURE)process.exit(99);";
    return spawn(process.execPath, ["-e", guard + source, ...args.split(" ")], {
      ...config, env: { HOME: home, USERPROFILE: home, PEER_FIXTURE: home, SystemRoot: process.env.SystemRoot },
    });
  };
  return { home, versions, key, create, args, calls, connect };
}

test("uploads ciphertext only, verifies the peer and skips matching published versions", async t => {
  const { home, versions, key, create, args, calls, connect } = fixture(t);
  const one = create();
  const folder = "sy-smoke-" + randomUUID();
  const copy = () => copyToPeer([...args, "--versions", versions, "--remote-dir", folder, "--remote-node", "homebrew"], connect);
  writeFileSync(join(versions, "leftover.partial"), "not published");
  const result = await copy();
  assert.deepEqual(result.versions, [{ name: basename(one.archive), sha256: one.sha256, status: "copied" }]);
  assert.equal(calls.length, 1);
  const { program, options, config } = calls[0];
  assert.equal(program, "ssh");
  assert.equal(config.shell, false);
  assert.equal(options.at(-2), "test-peer");
  assert.match(options.at(-1), /^\/opt\/homebrew\/bin\/node -e /);
  for (const flag of ["-oStrictHostKeyChecking=yes", "-oBatchMode=yes", "-oForwardAgent=no"]) assert.ok(options.includes(flag));
  assert.equal(options.join(" ").includes(key), false);
  assert.equal(options.join(" ").includes(readFileSync(key, "utf8").trim()), false);
  assert.deepEqual(readdirSync(join(home, folder)), [basename(one.archive)]);
  assert.deepEqual(readFileSync(join(home, folder, basename(one.archive))), readFileSync(one.archive));
  const two = create();
  const repeated = await copy();
  assert.equal(repeated.skipped, 1);
  assert.equal(repeated.copied, 1);
  assert.deepEqual(readFileSync(join(home, folder, basename(two.archive))), readFileSync(two.archive));
  assert.equal((await copy()).skipped, 2);
});

test("conflicts, tampering, interrupted uploads and bad acknowledgments fail closed", async t => {
  const { home, versions, create, args, connect, calls } = fixture(t);
  const { archive } = create();
  const send = fn => copyToPeer([...args, "--archive", archive], fn);
  const dir = join(home, ".switchyard-peer-backups");
  const target = join(dir, basename(archive));
  const damaged = readFileSync(archive);
  damaged[damaged.length - 1] ^= 1;
  const interrupted = (...params) => {
    const child = connect(...params);
    child.stdout.once("data", () => child.stdin.end());
    return child;
  };
  assert.equal((await send(interrupted)).failed, 1);
  assert.deepEqual(readdirSync(dir), []);
  const fake = () => spawn(process.execPath, ["-e", "console.log('skipped ' + 'a'.repeat(64))"]);
  assert.equal((await send(fake)).failed, 1);
  assert.equal(existsSync(target), false);
  writeFileSync(target, damaged);
  assert.equal((await send(connect)).failed, 1);
  assert.deepEqual(readFileSync(target), damaged);
  writeFileSync(archive, damaged);
  const count = calls.length;
  assert.equal((await send(connect)).failed, 1);
  assert.equal(calls.length, count);
  create();
  const recovered = await copyToPeer([...args, "--versions", versions], connect);
  assert.equal(recovered.failed, 1);
  assert.equal(recovered.copied, 1);
});

test("unsafe peer names, shell input and unapproved directories never reach SSH", async () => {
  let calls = 0;
  const connect = () => { calls++; throw Error(); };
  for (const options of [
    ["--peer", "peer;echo"], ["--peer=-F"], ["--peer", "peer", "--remote-dir", "../outside"],
    ["--peer", "peer", "--remote-dir", "not-approved"], ["--peer", "peer", "--remote-node", "node;echo"],
    ["--peer", "peer", "--versions", "also"], ["--peer", "peer", "--command", "custom"],
    ["--peer", "first", "--peer", "second"],
  ]) {
    await assert.rejects(copyToPeer(["--key-file", "test", "--archive", "file", ...options], connect));
  }
  assert.equal(calls, 0);
});
