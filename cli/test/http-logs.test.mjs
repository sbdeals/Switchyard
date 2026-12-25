import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import {
  acknowledgeRestart, configureHttpLogs, DEFAULT_LOG_PATH, LEGACY_LOG_PATH,
  MAX_LOG_BYTES, mergeAccessLog, removeAccessLog, rotateLog, rotationRuntimeSource,
} from "../../scripts/http-logs.mjs";
import { load } from "../../scripts/http-logs-yaml.mjs";
import { rotationOnlySource } from "../../scripts/http-logs-source.mjs";

function fixture(t, source = "entryPoints:\n  web:\n    address: ':80'\n") {
  const root = mkdtempSync(join(tmpdir(), "switchyard-http-logs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (source !== null) writeFileSync(join(root, "traefik.yml"), source);
  return root;
}

test("YAML merge adds safe JSON access logging and keeps original bytes/comments", () => {
  const source = "# TLS and entry points\nentryPoints:\n  websecure:\n    address: ':443' # keep\ncertificatesResolvers:\n  letsencrypt:\n    acme:\n      storage: /etc/dokploy/traefik/dynamic/acme.json\n";
  const result = mergeAccessLog(source);
  assert.equal(result.enabled, true);
  assert.equal(result.changed, true);
  assert.equal(result.sourcePath, DEFAULT_LOG_PATH);
  assert.equal(result.mountKind, "directory");
  assert.ok(result.source.endsWith(source.slice(source.indexOf("entryPoints:"))));
  assert.ok(result.source.startsWith("# TLS and entry points\n"));
  assert.deepEqual(load(result.source).accessLog, {
    filePath: DEFAULT_LOG_PATH, format: "json", bufferingSize: 100,
    fields: { headers: { defaultMode: "drop" } },
  });
  const again = mergeAccessLog(result.source);
  assert.equal(again.changed, false);
  assert.equal(again.source, result.source);
});

test("existing accessLog settings, filters, headers and comments are retained", () => {
  const source = `# operator logging\naccessLog: # existing\n  filePath: ${LEGACY_LOG_PATH} # Requests page\n  format: json\n  bufferingSize: 12\n  filters:\n    statusCodes: ['400-599']\n  fields:\n    headers:\n      defaultMode: redact\n      names:\n        Authorization: drop\napi:\n  dashboard: true\n`;
  const result = mergeAccessLog(source);
  assert.equal(result.enabled, true);
  assert.equal(result.changed, false);
  assert.equal(result.source, source);
  assert.equal(result.mountKind, "file");
  assert.equal(result.sourcePath, LEGACY_LOG_PATH);
});

test("Dokploy's Requests log drops headers by default and keeps its original path", () => {
  const source = `api: true\naccessLog:\n  filePath: ${LEGACY_LOG_PATH}\n  format: json\n  bufferingSize: 100\n`;
  const result = mergeAccessLog(source);
  assert.equal(result.enabled, true);
  assert.equal(result.changed, true);
  assert.deepEqual(load(result.source).accessLog, {
    ...load(source).accessLog, fields: { headers: { defaultMode: "drop" } },
  });
  assert.equal(mergeAccessLog(result.source).changed, false);
});

test("partial existing maps receive only missing settings, preserving nested comments", () => {
  const source = "accessLog:\n  format: json # keep inline\n  fields:\n    names: # our fields\n      RequestHost: keep\n# user API\napi: true\n";
  const result = mergeAccessLog(source);
  assert.equal(result.enabled, true);
  assert.ok(result.source.includes("  format: json # keep inline\n"));
  assert.ok(result.source.includes("    names: # our fields\n      RequestHost: keep\n"));
  assert.ok(result.source.includes("# user API\napi: true\n"));
  assert.equal(load(result.source).accessLog.fields.headers.defaultMode, "drop");
  assert.equal(mergeAccessLog(result.source).changed, false);
});

test("flow mappings, empty mappings and CRLF documents merge idempotently", () => {
  for (const source of [
    "accessLog: {} # keep\n",
    "accessLog: {format: json, fields: {names: {RequestHost: keep}}} # keep\n",
    "accessLog: null # keep\napi: true\n",
    "accessLog: # keep\napi: true\n",
    "---\r\n# keep\r\nentryPoints: {}\r\n...\r\n",
  ]) {
    const result = mergeAccessLog(source);
    assert.equal(result.enabled, true, JSON.stringify(result));
    assert.ok(result.source.includes("# keep"));
    assert.equal(mergeAccessLog(result.source).changed, false);
    if (source.includes("\r\n")) assert.ok(!result.source.replaceAll("\r\n", "").includes("\n"));
  }
});

test("unsupported paths, formats, buffering, invalid YAML and aliases are refused unchanged", () => {
  for (const source of [
    "accessLog:\n  filePath: /var/log/operator.log\n",
    "accessLog:\n  format: common\n",
    "accessLog:\n  bufferingSize: 1000000\n",
    "accessLog:\n  bufferingSize: -1\n",
    "accessLog:\n  filePath: null\n",
    "accessLog: false\n",
    "accessLog: {}\naccessLog: {}\n",
    "entryPoints: [not valid\n",
    "defaults: &defaults\n  format: json\naccessLog: *defaults\n",
    "accessLog: &logs\n  format: json\n",
    "api: true\n---\naccessLog: {}\n",
  ]) {
    const result = mergeAccessLog(source);
    assert.equal(result.enabled, false, source);
    assert.equal(result.changed, false);
    assert.equal(result.source, undefined);
    assert.ok(result.reason);
  }
});

test("invalid YAML diagnostics never expose source secrets", () => {
  const result = mergeAccessLog("password: PRIVATE_SENTINEL\naccessLog: {\n");
  assert.equal(result.enabled, false);
  assert.ok(!JSON.stringify(result).includes("PRIVATE_SENTINEL"));
});

const OWN = `accessLog:\n  filePath: ${DEFAULT_LOG_PATH}\n  format: json\n  bufferingSize: 100\n  fields:\n    headers:\n      defaultMode: drop\n`;

test("taking the log settings out again gives back the same file, byte for byte", () => {
  for (const source of [
    "# TLS and entry points\nentryPoints:\n  websecure:\n    address: ':443' # keep\napi: true\n",
    "\n\n# top\n\nproviders:\n  swarm: {}\n\n# the end\n",
    "---\r\n# keep\r\nentryPoints: {}\r\n...\r\n",
    "entryPoints: {}",
  ]) {
    const result = removeAccessLog(mergeAccessLog(source).source);
    assert.equal(result.changed, true, JSON.stringify(result));
    assert.equal(result.source, source);
  }
});

test("the log settings are found in every layout, for example after Dokploy has rewritten the file", () => {
  const flow = `accessLog: {fields: {headers: {defaultMode: drop}}, bufferingSize: 100, format: json, filePath: "${DEFAULT_LOG_PATH}"} # x\n`;
  for (const [source, wanted] of [
    [`api: true\n${OWN}# about providers\nproviders: {}\n`, "api: true\n# about providers\nproviders: {}\n"],
    [`api: true\n${OWN}`.trimEnd(), "api: true\n"],
    [`api: true\n${flow}providers: {}\n`, "api: true\nproviders: {}\n"],
  ]) {
    assert.equal(removeAccessLog(source).source, wanted);
  }
});

test("log settings that Switchyard didn't write stay", () => {
  for (const source of [
    "api: true\n",
    "accessLog: {}\n",
    `accessLog:\n  filePath: ${LEGACY_LOG_PATH}\n  format: json\n  bufferingSize: 100\n`,
  ]) {
    const result = removeAccessLog(source);
    assert.deepEqual([result.enabled, result.changed, result.source], [true, false, source]);
  }
  for (const source of [`${OWN}  filters:\n    statusCodes: ['500']\n`, OWN.replace("100", "50"), `{${JSON.stringify("accessLog")}: ${JSON.stringify(load(OWN).accessLog)}, api: true}\n`, `${OWN}api: {\n`]) {
    const result = removeAccessLog(source);
    assert.deepEqual([result.enabled, result.changed, result.source], [false, false, undefined], source);
    assert.match(result.reason, /aren't the ones that Switchyard wrote/);
  }
});

test("switching off gives back what was there before the first change", (t) => {
  for (const source of [
    "accessLog: {} # to Docker's log\napi: true\n",
    `accessLog:\n  filePath: ${LEGACY_LOG_PATH}\n`,
  ]) {
    const root = fixture(t, source);
    const config = join(root, "traefik.yml");
    const off = () => configureHttpLogs(root, removeAccessLog);
    assert.equal(configureHttpLogs(root).changed, true);
    assert.deepEqual([off().enabled, readFileSync(config, "utf8")], [true, source]);
    assert.equal(off().changed, false);

    // Somebody has changed the file in the meantime, so the backup is too old.
    configureHttpLogs(root);
    const changed = `${readFileSync(config, "utf8")}log: {}\n`;
    writeFileSync(config, changed);
    off();
    assert.ok(readFileSync(config, "utf8").includes("log: {}\n"));
  }
});

test("fully configured aliases remain unchanged while incomplete aliases are refused", () => {
  const source = `defaults: &logs\n  filePath: ${DEFAULT_LOG_PATH}\n  format: json\n  bufferingSize: 20\n  fields:\n    headers:\n      defaultMode: drop\naccessLog: *logs\n`;
  const result = mergeAccessLog(source);
  assert.equal(result.enabled, true);
  assert.equal(result.changed, false);
  assert.equal(result.source, source);
});

test("configure makes one private backup, keeps config inode and retries pending restart", (t) => {
  const source = "# original\napi: true\n";
  const root = fixture(t, source);
  const configPath = join(root, "traefik.yml");
  const inode = statSync(configPath).ino;
  const first = configureHttpLogs(root);
  assert.equal(first.enabled, true);
  assert.equal(first.changed, true);
  assert.equal(first.restartRequired, true);
  assert.equal(first.fileId, "");
  assert.equal(statSync(configPath).ino, inode);
  assert.equal(readFileSync(first.backupPath, "utf8"), source);
  assert.ok(existsSync(join(root, "dynamic/switchyard-access/access.log")));
  if (process.platform !== "win32") {
    assert.equal(statSync(first.backupPath).mode & 0o777, 0o600);
    assert.equal(statSync(join(root, "dynamic/switchyard-access")).mode & 0o777, 0o700);
    assert.equal(statSync(join(root, "dynamic/switchyard-access/access.log")).mode & 0o777, 0o600);
  }
  const second = configureHttpLogs(root);
  assert.equal(second.changed, false);
  assert.equal(second.restartRequired, true);
  assert.equal(readFileSync(second.backupPath, "utf8"), source);
  assert.deepEqual(acknowledgeRestart(root), { acknowledged: true });
  assert.equal(configureHttpLogs(root).restartRequired, false);
});

test("removing the log settings keeps the config's inode and retries a pending restart", (t) => {
  const source = "# original\napi: true\n";
  const root = fixture(t, source);
  const configPath = join(root, "traefik.yml");
  const inode = statSync(configPath).ino;
  configureHttpLogs(root);
  acknowledgeRestart(root);
  for (const changed of [true, false]) {
    const result = configureHttpLogs(root, removeAccessLog);
    assert.deepEqual([result.enabled, result.changed, result.restartRequired], [true, changed, true]);
  }
  assert.equal(readFileSync(configPath, "utf8"), source);
  assert.equal(statSync(configPath).ino, inode);
  acknowledgeRestart(root);
  assert.equal(configureHttpLogs(root, removeAccessLog).restartRequired, false);
});

test("legacy log returns its inode identity for single-file mounts", (t) => {
  const root = fixture(t, `accessLog:\n  filePath: ${LEGACY_LOG_PATH}\n`);
  const result = configureHttpLogs(root);
  assert.equal(result.enabled, true);
  assert.equal(result.mountKind, "file");
  const stat = statSync(join(root, "dynamic/access.log"));
  assert.equal(result.fileId, `${stat.dev}:${stat.ino}`);
  assert.ok(!existsSync(join(root, "dynamic/switchyard-access")));
});

test("missing config is a safe unavailable result without creating files", (t) => {
  const root = fixture(t, null);
  const result = configureHttpLogs(root);
  assert.equal(result.enabled, false);
  assert.equal(result.changed, false);
  assert.match(result.reason, /not available yet/);
  assert.ok(!existsSync(join(root, "dynamic/switchyard-access")));
});

test("unsupported existing config has no filesystem side effects", (t) => {
  const source = "accessLog:\n  format: common\n";
  const root = fixture(t, source);
  assert.equal(configureHttpLogs(root).enabled, false);
  assert.equal(readFileSync(join(root, "traefik.yml"), "utf8"), source);
  assert.ok(!existsSync(join(root, "dynamic/switchyard-access")));
  assert.ok(!existsSync(join(root, "traefik.yml.switchyard-http-logs.bak")));
});

test("symlink and hard-link config/log paths are refused without following them", (t) => {
  for (const kind of ["config", "directory", "parent", "log", "hardlink", "backup"]) {
    const root = fixture(t);
    const target = join(root, "operator-file");
    writeFileSync(target, "operator data");
    if (kind === "config") {
      rmSync(join(root, "traefik.yml"));
      symlinkSync(target, join(root, "traefik.yml"));
    } else if (kind === "parent") {
      mkdirSync(join(root, "private"));
      symlinkSync(join(root, "private"), join(root, "dynamic"));
    } else if (kind === "directory") {
      mkdirSync(join(root, "private"));
      mkdirSync(join(root, "dynamic"));
      symlinkSync(join(root, "private"), join(root, "dynamic/switchyard-access"));
    } else if (kind === "backup") {
      symlinkSync(target, join(root, "traefik.yml.switchyard-http-logs.bak"));
    } else {
      mkdirSync(join(root, "dynamic/switchyard-access"), { recursive: true });
      if (kind === "hardlink") linkSync(target, join(root, "dynamic/switchyard-access/access.log"));
      else symlinkSync(target, join(root, "dynamic/switchyard-access/access.log"));
    }
    assert.equal(configureHttpLogs(root).enabled, false, kind);
    assert.equal(readFileSync(target, "utf8"), "operator data");
    if (kind === "parent") assert.ok(!existsSync(join(root, "private/switchyard-access")));
  }
});

test("standalone rotation worker fits Windows argv and matches the shell artifact", async (t) => {
  const source = rotationOnlySource();
  assert.ok(Buffer.byteLength(source) < 8 * 1024);
  assert.equal(source, rotationRuntimeSource());
  assert.equal(readFileSync(new URL("../../scripts/http-logs-rotate.mjs", import.meta.url), "utf8"), `${source}\n`);
  const root = fixture(t, null);
  const path = join(root, "access.log");
  writeFileSync(path, Buffer.alloc(MAX_LOG_BYTES + 1, "x"));
  const args = [process.execPath, "rotate", "--path", path, "--once"];
  // Evaluate the actual worker without spawning a process (sandbox EPERM).
  const sandboxedSource = `const process = { pid: ${process.pid}, argv: ${JSON.stringify(args)} };\n${source}`;
  await import(`data:text/javascript;base64,${Buffer.from(sandboxedSource).toString("base64")}`);
  assert.equal(statSync(path).size, 0);
  assert.equal(statSync(`${path}.1`).size, MAX_LOG_BYTES);
});

test("legacy rotation truncates in place only above 10 MiB and writes no archive", async (t) => {
  const path = join(fixture(t, null), "access.log");
  const limit = 10 * 1024 * 1024;
  writeFileSync(path, Buffer.alloc(limit));
  const inode = statSync(path).ino;
  assert.deepEqual(rotateLog(path, { archive: false }), { rotated: false, size: limit });
  fs.appendFileSync(path, "x");
  const args = [process.execPath, "rotate", "--path", path, "--archive", "false", "--once"];
  const worker = `const process = { pid: ${process.pid}, argv: ${JSON.stringify(args)} };\n${rotationOnlySource()}`;
  await import(`data:text/javascript;base64,${Buffer.from(worker).toString("base64")}`);
  assert.equal(statSync(path).ino, inode);
  assert.equal(statSync(path).size, 0);
  assert.ok(!existsSync(`${path}.1`));
});

test("a partial YAML write restores the latest operator config and preserves its inode", (t) => {
  const root = fixture(t, "api: true\n");
  const first = configureHttpLogs(root);
  acknowledgeRestart(root);
  const configPath = join(root, "traefik.yml");
  const edited = "# operator changed this after first setup\napi: false\n";
  writeFileSync(configPath, edited);
  const inode = statSync(configPath).ino;
  const originalWrite = fs.writeSync;
  let calls = 0;
  const patch = mock.method(fs, "writeSync", (fd, bytes, offset, length, position) => {
    // Ignore writeFileSync's internal calls for the snapshot/marker files.
    if (position === 0 && bytes.toString().includes("accessLog:")) {
      calls++;
      return originalWrite(fd, bytes, offset, Math.min(12, length), position);
    }
    if (calls === 1 && position === 12) { calls++; throw new Error("Injected disk failure"); }
    return originalWrite(fd, bytes, offset, length, position);
  });
  syncBuiltinESMExports();
  try {
    const result = configureHttpLogs(root);
    assert.equal(result.enabled, false);
    assert.match(result.reason, /previous config was restored/);
    assert.equal(readFileSync(configPath, "utf8"), edited);
    assert.equal(statSync(configPath).ino, inode);
    assert.equal(readFileSync(first.backupPath, "utf8"), "api: true\n");
    assert.ok(!existsSync(`${configPath}.switchyard-http-logs.pending`));
  } finally { patch.mock.restore(); syncBuiltinESMExports(); }
});

test("failed rollback retains the latest recovery snapshot without replacing it on retry", (t) => {
  const source = "# latest operator config\napi: true\n";
  const root = fixture(t, source);
  const configPath = join(root, "traefik.yml");
  const originalWrite = fs.writeSync;
  let damaged = false;
  const patch = mock.method(fs, "writeSync", (fd, bytes, offset, length, position) => {
    if (damaged) throw new Error("Injected persistent disk failure");
    if (position === 0 && bytes.toString().includes("accessLog:")) {
      damaged = true;
      return originalWrite(fd, bytes, offset, Math.min(12, length), position);
    }
    return originalWrite(fd, bytes, offset, length, position);
  });
  syncBuiltinESMExports();
  try {
    const result = configureHttpLogs(root);
    assert.equal(result.enabled, false);
    assert.match(result.reason, /rollback failed/);
    assert.equal(readFileSync(`${configPath}.switchyard-http-logs.pending`, "utf8"), source);
  } finally { patch.mock.restore(); syncBuiltinESMExports(); }
  writeFileSync(configPath, "api: false\n");
  const retry = configureHttpLogs(root);
  assert.equal(retry.enabled, false);
  assert.match(retry.reason, /previous HTTP log update needs recovery/);
  assert.equal(readFileSync(configPath, "utf8"), "api: false\n");
  assert.equal(readFileSync(`${configPath}.switchyard-http-logs.pending`, "utf8"), source);
});

test("rotation retains only a bounded tail archive and preserves the open log inode", (t) => {
  const root = fixture(t, null);
  const path = join(root, "access.log");
  writeFileSync(path, "0123456789ABCDEFGH");
  const inode = statSync(path).ino;
  assert.deepEqual(rotateLog(path, { maxBytes: 8 }), { rotated: true, size: 18 });
  assert.equal(statSync(path).ino, inode);
  assert.equal(statSync(path).size, 0);
  assert.equal(readFileSync(`${path}.1`, "utf8"), "ABCDEFGH");
  writeFileSync(path, "abcdefghijklmnop");
  rotateLog(path, { maxBytes: 8 });
  assert.equal(readFileSync(`${path}.1`, "utf8"), "ijklmnop");
  assert.ok(!existsSync(`${path}.2`));
  if (process.platform !== "win32") assert.equal(lstatSync(`${path}.1`).mode & 0o777, 0o600);
});

test("rotation leaves small logs alone and rejects links and invalid caps", (t) => {
  const root = fixture(t, null);
  const path = join(root, "access.log");
  writeFileSync(path, "small");
  assert.deepEqual(rotateLog(path, { maxBytes: 8 }), { rotated: false, size: 5 });
  assert.equal(readFileSync(path, "utf8"), "small");
  for (const maxBytes of [0, -1, 1.5, MAX_LOG_BYTES + 1]) assert.throws(() => rotateLog(path, { maxBytes }));
  symlinkSync(path, join(root, "linked.log"));
  assert.throws(() => rotateLog(join(root, "linked.log"), { maxBytes: 1 }));
  symlinkSync(path, `${path}.1`);
  assert.throws(() => rotateLog(path, { maxBytes: 1 }));
  assert.equal(readFileSync(path, "utf8"), "small");
});
