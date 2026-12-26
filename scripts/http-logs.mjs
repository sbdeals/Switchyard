// Shared by switchyard up and the Linux bootstrap. Keep this dependency-free
// except for the vendored YAML parser: callers run it in an isolated Node image.
import { load } from "./http-logs-yaml.mjs";
import {
  closeSync, constants, existsSync, fstatSync, fsyncSync,
  ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, readSync,
  renameSync, unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

export const TRAEFIK_ROOT = "/etc/dokploy/traefik";
// Dokploy mounts its dynamic directory into Traefik. This isolated child is
// visible to that writer without mounting sibling ACME keys into the dashboard.
export const DEFAULT_LOG_PATH = `${TRAEFIK_ROOT}/dynamic/switchyard-access/access.log`;
export const LEGACY_LOG_PATH = `${TRAEFIK_ROOT}/dynamic/access.log`;
export const MAX_LOG_BYTES = 10 * 1024 * 1024;
export const ROTATION_INTERVAL_MS = 1000;
const BACKUP_SUFFIX = ".switchyard-http-logs.bak";
const RESTART_MARKER = ".switchyard-http-logs-restart";
const DEFAULTS = {
  filePath: DEFAULT_LOG_PATH,
  format: "json",
  bufferingSize: 100,
  fields: { headers: { defaultMode: "drop" } },
};

function isMapping(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function unsupported(reason) {
  return { enabled: false, changed: false, reason };
}

// js-yaml supplies source positions while parsing. Insert only missing keys;
// never serialize the existing document, which would discard its comments.
function parseDocument(source) {
  const stack = [];
  let root;
  const value = load(source, {
    listener(event, state) {
      if (event === "open") {
        stack.push({ start: state.position, children: [] });
      } else {
        const node = stack.pop();
        Object.assign(node, {
          end: state.position, kind: state.kind, value: state.result,
          anchor: state.anchor,
        });
        if (stack.length) stack.at(-1).children.push(node);
        else root = node;
      }
    },
  });
  return { value, root };
}

function childValue(node, key) {
  if (!node) return undefined;
  for (let index = 0; index + 1 < node.children.length; index += 2) {
    if (node.children[index].value === key) return node.children[index + 1];
  }
  return undefined;
}

function blockLines(values, indent, newline) {
  return Object.entries(values).map(([key, value]) => isMapping(value)
    ? `${indent}${key}:${newline}${blockLines(value, `${indent}  `, newline)}`
    : `${indent}${key}: ${JSON.stringify(value)}${newline}`).join("");
}

function insertMissing(source, node, additions, edits, newline) {
  if (!Object.keys(additions).length) return;
  if (!node || node.anchor) {
    throw new Error("Missing accessLog settings in a YAML anchor/alias cannot be safely added; add them explicitly.");
  }
  const raw = source.slice(node.start, node.end);
  const first = raw.search(/\S/);
  if (node.value === null) {
    // Empty `accessLog:` and explicit `accessLog: null` both enable defaults.
    if (node.kind === "scalar") {
      const match = raw.match(/^(\s*)(?:null|Null|NULL|~)(?=\s|$)/);
      if (!match) throw new Error("Unsupported empty accessLog mapping.");
      edits.push({ start: node.start + match[1].length, end: node.start + match[0].length, text: JSON.stringify(additions) });
    } else {
      edits.push({ start: node.start, end: node.start, text: ` ${JSON.stringify(additions)} ` });
    }
    return;
  }
  if (node.kind !== "mapping") {
    throw new Error("Missing accessLog settings in a YAML alias cannot be safely added; add them explicitly.");
  }
  if (first >= 0 && raw[first] === "{") {
    const contents = JSON.stringify(additions).slice(1, -1);
    edits.push({ start: node.start + first + 1, end: node.start + first + 1, text: `${contents}${node.children.length ? ", " : ""}` });
    return;
  }
  const firstKey = node.children[0];
  if (!firstKey) throw new Error("Unsupported accessLog mapping layout; add its settings explicitly.");
  const lineStart = source.lastIndexOf("\n", firstKey.start - 1) + 1;
  const indent = source.slice(lineStart, firstKey.start);
  if (!/^ *$/.test(indent)) throw new Error("Unsupported YAML mapping layout; add accessLog settings explicitly.");
  edits.push({ start: lineStart, end: lineStart, text: blockLines(additions, indent, newline) });
}

function mergeDefaults(source, value, node, defaults, edits, newline) {
  if (value === null || value === undefined) {
    insertMissing(source, node, defaults, edits, newline);
    return;
  }
  if (!isMapping(value)) throw new Error("accessLog and its fields/headers settings must be YAML mappings.");
  const additions = {};
  for (const [key, fallback] of Object.entries(defaults)) {
    if (!Object.hasOwn(value, key)) additions[key] = fallback;
    else if (isMapping(fallback)) mergeDefaults(source, value[key], childValue(node, key), fallback, edits, newline);
  }
  insertMissing(source, node, additions, edits, newline);
}

/** Return a byte-preserving merge, or an actionable refusal without mutation. */
export function mergeAccessLog(source) {
  try {
    if (typeof source !== "string" || Buffer.byteLength(source) > 1024 * 1024) {
      return unsupported("Traefik YAML must be a text file no larger than 1 MiB.");
    }
    const { value, root } = parseDocument(source);
    if (!isMapping(value)) return unsupported("Traefik YAML must contain a single mapping document.");
    const accessLog = value.accessLog;
    if (accessLog !== undefined && accessLog !== null && !isMapping(accessLog)) {
      return unsupported("Existing accessLog is not a YAML mapping; leaving it unchanged.");
    }
    const filePath = accessLog?.filePath ?? DEFAULT_LOG_PATH;
    if (filePath !== DEFAULT_LOG_PATH && filePath !== LEGACY_LOG_PATH) {
      return unsupported(`Existing accessLog.filePath is unsupported. Use ${DEFAULT_LOG_PATH} (recommended) or ${LEGACY_LOG_PATH}; existing config was kept.`);
    }
    if (accessLog && Object.hasOwn(accessLog, "filePath") && accessLog.filePath !== filePath) {
      return unsupported("Existing accessLog.filePath must be an explicit supported filename.");
    }
    if (accessLog?.format !== undefined && accessLog.format !== "json") {
      return unsupported("Existing accessLog.format must be json to read HTTP logs; existing config was kept.");
    }
    if (accessLog && Object.hasOwn(accessLog, "bufferingSize") &&
        (!Number.isSafeInteger(accessLog.bufferingSize) || accessLog.bufferingSize < 0 || accessLog.bufferingSize > 10000)) {
      return unsupported("Existing accessLog.bufferingSize must be an integer between 0 and 10000; existing config was kept.");
    }
    const edits = [];
    const newline = source.includes("\r\n") ? "\r\n" : "\n";
    if (!Object.hasOwn(value, "accessLog")) insertMissing(source, root, { accessLog: DEFAULTS }, edits, newline);
    else mergeDefaults(source, accessLog, childValue(root, "accessLog"), DEFAULTS, edits, newline);
    let output = source;
    for (const edit of edits.sort((left, right) => right.start - left.start)) {
      output = output.slice(0, edit.start) + edit.text + output.slice(edit.end);
    }
    // Validate the resulting document as a whole before touching disk.
    const merged = load(output);
    if (merged.accessLog.filePath !== filePath || merged.accessLog.format !== "json") {
      return unsupported("Could not safely merge accessLog into this YAML layout; existing config was kept.");
    }
    return { enabled: true, changed: output !== source, source: output, sourcePath: filePath,
      mountKind: filePath === LEGACY_LOG_PATH ? "file" : "directory" };
  } catch (error) {
    // Parser diagnostics may quote config secrets. Expose a generic diagnostic.
    return unsupported(error?.name === "YAMLException"
      ? "Traefik YAML is invalid or contains duplicate keys; existing config was kept."
      : error.message);
  }
}

/** Take out the settings that mergeAccessLog wrote. Anything else that logs stays as it is. */
export function removeAccessLog(source, backup) {
  const result = { enabled: true, changed: false, source, sourcePath: DEFAULT_LOG_PATH, mountKind: "directory" };
  // The backup is what was there before, unless somebody has changed the file since.
  if (backup && backup !== source && mergeAccessLog(backup).source === source) return { ...result, changed: true, source: backup };
  try {
    const { value, root } = parseDocument(source);
    if (value?.accessLog?.filePath !== DEFAULT_LOG_PATH) return result;
    const { accessLog, ...others } = value;
    const index = root.children.findIndex((node, position) => position % 2 === 0 && node.value === "accessLog");
    let last = root.children[index + 1];
    while (last.children.length) last = last.children.at(-1);
    const start = source.lastIndexOf("\n", root.children[index].start) + 1;
    const end = source.indexOf("\n", last.end) + 1 || source.length;
    const output = source.slice(0, start) + source.slice(end);
    if (isDeepStrictEqual(accessLog, DEFAULTS) && isDeepStrictEqual(load(output), others)) {
      return { ...result, changed: true, source: output };
    }
  } catch { /* The reason below fits. */ }
  return unsupported(`The accessLog settings aren't the ones that Switchyard wrote, so they stay. To stop it, delete them from ${TRAEFIK_ROOT}/traefik.yml, then run \`docker restart dokploy-traefik\`.`);
}

function requireRegular(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    throw new Error("HTTP log/config files must be regular files without symlinks or hard links.");
  }
  return stat;
}

function requireDirectory(path) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("HTTP log directories must be real directories, not symlinks.");
  }
}

function createRegular(path, contents, mode = 0o600) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try { writeFileSync(fd, contents); fsyncSync(fd); } finally { closeSync(fd); }
}

/** Configure only files under root. root is overridable for isolated tests. */
export function configureHttpLogs(root = TRAEFIK_ROOT, edit = mergeAccessLog) {
  const configPath = join(root, "traefik.yml");
  const backupPath = `${configPath}${BACKUP_SUFFIX}`;
  const recoveryPath = `${configPath}.switchyard-http-logs.pending`;
  try {
    if (!isAbsolute(root)) return unsupported("Traefik root must be an absolute path.");
    if (!existsSync(root) || !existsSync(configPath)) return unsupported("Traefik config is not available yet; rerun switchyard up after Dokploy creates traefik.yml.");
    requireDirectory(root);
    const configStat = requireRegular(configPath);
    if (configStat.size > 1024 * 1024) return unsupported("Traefik YAML must be no larger than 1 MiB.");
    const source = readFileSync(configPath, "utf8");
    if (existsSync(backupPath)) requireRegular(backupPath);
    const result = edit(source, existsSync(backupPath) && readFileSync(backupPath, "utf8"));
    if (!result.enabled) return result;
    const relativePath = result.sourcePath.slice(TRAEFIK_ROOT.length + 1);
    const logPath = join(root, relativePath);
    let logDirectory = root;
    for (const part of dirname(relativePath).split("/")) {
      logDirectory = join(logDirectory, part);
      if (!existsSync(logDirectory)) mkdirSync(logDirectory, { mode: 0o700 });
      requireDirectory(logDirectory);
    }
    if (!existsSync(logPath)) createRegular(logPath, "");
    const logStat = requireRegular(logPath);
    // Confirm rotation can open the file before enabling the reader/config.
    const logFd = openSync(logPath, constants.O_RDWR | constants.O_NOFOLLOW);
    closeSync(logFd);
    const markerPath = join(root, RESTART_MARKER);
    if (result.changed) {
      if (!existsSync(backupPath)) createRegular(backupPath, source);
      if (existsSync(markerPath)) requireRegular(markerPath);
      else createRegular(markerPath, "Traefik restart required for its HTTP log settings.\n");
      const fd = openSync(configPath, constants.O_RDWR | constants.O_NOFOLLOW);
      try {
        const current = fstatSync(fd);
        if (current.ino !== configStat.ino || current.dev !== configStat.dev || readFileSync(fd, "utf8") !== source) {
          throw new Error("Traefik config changed concurrently; rerun switchyard up.");
        }
        // Retain the latest operator config as well as the immutable first
        // backup, including when a full disk prevents an in-place rollback.
        if (existsSync(recoveryPath)) {
          requireRegular(recoveryPath);
          if (readFileSync(recoveryPath, "utf8") !== source) {
            throw new Error(`A previous HTTP log update needs recovery; review ${recoveryPath} before retrying.`);
          }
        } else createRegular(recoveryPath, source);
        const writeContents = (contents) => {
          const bytes = Buffer.from(contents);
          let written = 0;
          while (written < bytes.length) {
            const count = writeSync(fd, bytes, written, bytes.length - written, written);
            if (!count) throw new Error("Traefik config write made no progress.");
            written += count;
          }
          ftruncateSync(fd, bytes.length);
          fsyncSync(fd);
        };
        try {
          // Keep the inode: Traefik may bind-mount this individual config file.
          writeContents(result.source);
        } catch {
          try { writeContents(source); }
          catch {
            throw new Error(`Traefik config update and rollback failed. Restore the latest config from ${recoveryPath} before restarting Traefik.`);
          }
          try { unlinkSync(recoveryPath); } catch { /* keep recovery copy */ }
          throw new Error("Traefik config update failed; the previous config was restored. Check disk space and permissions, then retry.");
        }
        // A failed cleanup is safe: leave the private recovery copy available.
        try { unlinkSync(recoveryPath); } catch { /* keep recovery copy */ }
      } finally { closeSync(fd); }
    }
    return { enabled: true, changed: result.changed, restartRequired: existsSync(markerPath),
      sourcePath: result.sourcePath, mountKind: result.mountKind,
      fileId: result.mountKind === "file" ? `${logStat.dev}:${logStat.ino}` : "",
      backupPath: existsSync(backupPath) ? backupPath : "" };
  } catch (error) {
    return unsupported(error.code
      ? `Cannot configure HTTP logs (${error.code}); check Traefik file ownership and permissions.`
      : error.message);
  }
}

export function acknowledgeRestart(root = TRAEFIK_ROOT) {
  requireDirectory(root);
  const markerPath = join(root, RESTART_MARKER);
  if (existsSync(markerPath)) { requireRegular(markerPath); unlinkSync(markerPath); }
  return { acknowledged: true };
}

/** Copy at most one bounded tail archive, then truncate the existing inode. */
export function rotateLog(path, { maxBytes = MAX_LOG_BYTES, archive = true } = {}) {
  if (!isAbsolute(path)) throw new Error("HTTP log path must be absolute.");
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_LOG_BYTES) {
    throw new Error(`HTTP log size cap must be between 1 and ${MAX_LOG_BYTES} bytes.`);
  }
  const expected = requireRegular(path);
  const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
  let temporary;
  try {
    const stat = fstatSync(fd);
    if (stat.ino !== expected.ino || stat.dev !== expected.dev) throw new Error("HTTP log changed while opening it.");
    if (stat.size <= maxBytes) return { rotated: false, size: stat.size };
    if (archive) {
      const archivePath = `${path}.1`;
      if (existsSync(archivePath)) requireRegular(archivePath);
      temporary = `${archivePath}.tmp-${process.pid}`;
      const bytes = Buffer.alloc(maxBytes);
      let read = 0;
      while (read < bytes.length) {
        const count = readSync(fd, bytes, read, bytes.length - read, stat.size - maxBytes + read);
        if (!count) break;
        read += count;
      }
      try {
        createRegular(temporary, bytes.subarray(0, read));
        renameSync(temporary, archivePath);
        temporary = undefined;
      } catch (error) {
        // Retention takes priority over an archive when the disk is already full.
        if (error.code !== "ENOSPC" && error.code !== "EDQUOT") throw error;
      }
    }
    ftruncateSync(fd, 0);
    fsyncSync(fd);
    return { rotated: true, size: stat.size };
  } finally {
    closeSync(fd);
    if (temporary && existsSync(temporary)) unlinkSync(temporary);
  }
}

async function runRotation(options) {
  const option = (name, fallback) => {
    const index = options.indexOf(name);
    if (index < 0) return fallback;
    if (!options[index + 1] || options[index + 1].startsWith("--")) throw new Error(`Missing ${name} value.`);
    return options[index + 1];
  };
  const path = option("--path", "/logs/access.log");
  const archive = option("--archive", "true") !== "false";
  do {
    rotateLog(path, { archive });
    if (options.includes("--once")) break;
    await new Promise((resolve) => setTimeout(resolve, ROTATION_INTERVAL_MS));
  } while (true);
}

export async function main(args) {
  const [action, ...options] = args;
  const option = (name, fallback) => {
    const index = options.indexOf(name);
    if (index < 0) return fallback;
    if (!options[index + 1] || options[index + 1].startsWith("--")) throw new Error(`Missing ${name} value.`);
    return options[index + 1];
  };
  if (action === "configure") {
    process.stdout.write(`${JSON.stringify(configureHttpLogs(option("--root", TRAEFIK_ROOT)))}\n`);
  } else if (action === "remove") {
    process.stdout.write(`${JSON.stringify(configureHttpLogs(option("--root", TRAEFIK_ROOT), removeAccessLog))}\n`);
  } else if (action === "acknowledge") {
    process.stdout.write(`${JSON.stringify(acknowledgeRestart(option("--root", TRAEFIK_ROOT)))}\n`);
  } else if (action === "rotate") {
    await runRotation(options);
  } else throw new Error("Expected configure, remove, acknowledge, or rotate.");
}

// Docker records -e source in its container config so the worker survives
// restarts. Keep the worker below Windows' argv limit by omitting the YAML
// parser and configuration code. Build from the actual shared functions.
export function rotationRuntimeSource() {
  return [
    'import { closeSync, constants, existsSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";',
    'import { isAbsolute } from "node:path";',
    `const MAX_LOG_BYTES = ${MAX_LOG_BYTES};`,
    `const ROTATION_INTERVAL_MS = ${ROTATION_INTERVAL_MS};`,
    requireRegular.toString(),
    createRegular.toString(),
    rotateLog.toString(),
    runRotation.toString(),
    'if (process.argv[1] !== "rotate") throw new Error("Expected rotate.");',
    'await runRotation(process.argv.slice(2)).catch((error) => { console.error(`HTTP log rotation failed${error.code ? ` (${error.code})` : ""}.`); process.exitCode = 1; });',
  ].join("\n");
}

// Supports an imported module for tests, `node file`, stdin (`node -`), and
// inline execution (`node -e source`), including Docker's restartable rotator.
const direct = process.argv[1] === "-" || process.argv[1] === "configure" || process.argv[1] === "remove" ||
  process.argv[1] === "acknowledge" || process.argv[1] === "rotate" ||
  (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href);
if (direct) {
  const offset = ["configure", "remove", "acknowledge", "rotate"].includes(process.argv[1]) ? 1 : 2;
  main(process.argv.slice(offset)).catch((error) => {
    console.error(`HTTP logs helper failed${error.code ? ` (${error.code})` : ""}.`);
    process.exitCode = 1;
  });
}
