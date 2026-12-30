#!/usr/bin/env node
// Offline only. See docs/peer-backup.md for the approval and recovery contracts.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  openSync, readdirSync, readSync, realpathSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const chunkSize = 1024 * 1024;
const maxManifest = 4 * chunkSize;
const hash = () => createHash("sha256");
const hex = /^[a-f0-9]{64}$/i;
function check(ok, message) {
  if (!ok) throw new Error(message);
}

function local(path) {
  // macOS provides these system aliases for temporary directories.
  const full = resolve(path);
  const file = process.platform === "darwin" ? full.replace(/^\/(tmp|var)\//, "/private/$1/") : full;
  check(!file.startsWith("\\\\") && !file.slice(2).includes(":"), "Use a local filesystem path.");
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    check(lstatSync(dir).isDirectory(), "Parent must be a directory without links.");
  }
  return file;
}

function input(path, fn, retain = false) {
  const expected = lstatSync(path);
  check(expected.isFile() && expected.nlink === 1, "Expected a regular file without links.");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let retained = false;
  try {
    const info = fstatSync(fd);
    check(info.isFile() && info.dev === expected.dev && info.ino === expected.ino, "Input changed.");
    const result = fn(fd, info);
    const after = fstatSync(fd);
    check(after.size === info.size && after.ctimeMs === info.ctimeMs, "Input changed.");
    // The sender streams this same authenticated handle, never reopens by path.
    if (retain) {
      retained = true;
      return { fd, size: info.size, sha256: result.sha256 };
    }
    return result;
  } finally { if (!retained) closeSync(fd); }
}

function read(fd, length) {
  const data = Buffer.allocUnsafe(length);
  for (let pos = 0; pos < length;) {
    const count = readSync(fd, data, pos, length - pos, null);
    check(count, "Truncated input.");
    pos += count;
  }
  return data;
}

function safeName(name) {
  // One portable component, no traversal, alternate streams or Windows devices.
  check(typeof name === "string" && /^[a-z0-9_. -]{1,255}$/i.test(name) && !/[. ]$/.test(name)
    && !/^(con|prn|aux|nul|com\d|lpt\d) *(\.|$)/i.test(name), "Unsafe snapshot name.");
}

function validate(entries) {
  check(Array.isArray(entries) && entries.length <= 20000, "Invalid snapshot manifest.");
  const seen = new Set(), dirs = new Set();
  let files = 0, bytes = 0;
  for (const { path, size } of entries) {
    const parts = path.split("/");
    parts.forEach(safeName);
    check(!seen.has(path.toLowerCase()) && parts.length <= 3 &&
      (parts.length === 1 ? seen.size === 0 : dirs.has(parts.slice(0, -1).join("/"))), "Invalid snapshot path.");
    seen.add(path.toLowerCase());
    if (size === null) dirs.add(path);
    else {
      check(Number.isSafeInteger(size) && size >= 0, "Invalid snapshot size.");
      bytes += size;
      files++;
    }
  }
  check(files && bytes && Number.isSafeInteger(bytes), "Empty or oversized snapshot.");
  return { files, bytes };
}

function snapshot(source, expected) {
  const root = basename(source), entries = [], sums = new Map();
  function walk(path) {
    const file = join(dirname(source), path);
    const info = lstatSync(file);
    check(info.isDirectory() || (info.isFile() && info.nlink === 1), "Snapshot contains a link or special file.");
    check(entries.length < 20000 && path.split("/").length <= 3, "Too many files or levels.");
    entries.push({ path, size: info.isDirectory() ? null : info.size });
    if (info.isDirectory()) for (const child of readdirSync(file).sort()) {
      safeName(child);
      walk(path + "/" + child);
    }
  }
  safeName(root);
  const directory = lstatSync(source).isDirectory();
  if (directory) {
    check(!expected && /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ$/.test(root), "Select one completed dashboard copy.");
  } else {
    check(hex.test(expected) && !/\.(part|partial|tmp)$/i.test(root), "Supply --sha256 for a completed file.");
    sums.set(root, expected.toLowerCase());
  }
  walk(root);
  validate(entries);
  if (!directory) return { entries, sums };

  // Match dashboard/backup/backup.sh. Hash the markers too, so replacements
  // between approval and encryption fail even if the file length stays equal.
  const metadata = name => input(join(source, name), (fd, info) => {
    check(info.size <= maxManifest, "Oversized backup metadata.");
    const data = read(fd, info.size);
    sums.set(root + "/" + name, hash().update(data).digest("hex"));
    return data.toString("utf8");
  });
  const about = metadata("about.tsv"), parts = metadata("parts.tsv");
  const finished = /^finished\t([1-9]\d*)$/m.exec(about);
  const tested = /^ok\t(\d+)\t\d+\t\d+\t\d+\t\t\r?\n?$/.exec(metadata("tested.tsv"));
  check(finished && tested && Number(tested[1]) >= Number(finished[1]) &&
    /^missing\t0$/m.test(about) && parts.trim() && !/^missing\t/m.test(parts), "Incomplete or untested backup.");
  const checksums = metadata("SHA256SUMS");
  let hasParts = false, hasPayload = false;
  for (const line of checksums.trimEnd().split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})  (.+)$/.exec(line);
    check(match, "Invalid SHA256SUMS.");
    const path = root + "/" + match[2];
    check(!sums.has(path) || sums.get(path) === match[1], "Conflicting checksums.");
    if (match[2] === "parts.tsv") hasParts = true;
    if (!sums.has(path)) hasPayload = true;
    sums.set(path, match[1]);
  }
  check(hasPayload && hasParts, "Missing checksums.");
  for (const { path, size } of entries) {
    check(size === null || sums.has(path) || ["apps.tsv", "README.txt", "restore.sh"].includes(path.slice(root.length + 1)),
      "File not covered by dashboard checksums.");
  }
  return { entries, sums };
}

// Each record has its own GCM tag. Its authenticated position and the encrypted
// manifest fix the order, chunk lengths and exact end of the archive.
const aad = (name, index) => Buffer.from(`SYP1 ${name} ${index}`);
function seal(fd, name, key, source, { entries, sums }) {
  const manifest = Buffer.from(JSON.stringify(entries));
  check(manifest.length <= maxManifest, "Oversized manifest.");
  const header = Buffer.alloc(8);
  header.write("SYP1");
  header.writeUInt32BE(manifest.length, 4);
  writeFileSync(fd, header);
  let index = 0;
  function record(data) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(aad(name, index++));
    writeFileSync(fd, Buffer.concat([nonce, cipher.update(data), cipher.final(), cipher.getAuthTag()]));
  }
  record(manifest);
  for (const { path, size } of entries) {
    if (size === null) continue;
    input(local(join(dirname(source), path)), (src, info) => {
      check(info.size === size, "Source size changed.");
      const digest = hash();
      for (let left = size; left > 0; left -= chunkSize) {
        const data = read(src, Math.min(left, chunkSize));
        digest.update(data);
        record(data);
      }
      check(!sums.has(path) || sums.get(path) === digest.digest("hex"), "Snapshot checksum mismatch.");
      sums.delete(path);
    });
  }
  check(!sums.size, "Missing checksummed file.");
  fsyncSync(fd);
}

function inspect(file, name, key, { to, expected, retain } = {}) {
  const created = [];
  try {
    return input(file, scan, retain);
  } catch (error) {
    for (const [path, remove] of created.reverse()) remove(path);
    throw error;
  }
  function scan(fd, info) {
    const header = read(fd, 8), length = header.readUInt32BE(4);
    check(header.subarray(0, 4).equals(Buffer.from("SYP1")) && length <= maxManifest, "Invalid archive.");
    const digest = hash().update(header);
    let index = 0, consumed = 8;
    function record(bytes) {
      const data = read(fd, 28 + bytes);
      consumed += data.length;
      digest.update(data);
      const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
      cipher.setAAD(aad(name, index++));
      cipher.setAuthTag(data.subarray(-16));
      return Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]);
    }
    const entries = JSON.parse(record(length).toString("utf8"));
    const summary = validate(entries);
    if (to) { mkdirSync(to, 0o700); created.push([to, rmdirSync]); }
    for (const { path, size } of entries) {
      const target = to && join(to, path);
      if (size === null) {
        if (to) { mkdirSync(target, 0o700); created.push([target, rmdirSync]); }
        continue;
      }
      const out = to ? openSync(target, "wx", 0o600) : undefined;
      if (to) created.push([target, unlinkSync]);
      try {
        for (let left = size; left > 0; left -= chunkSize) {
          const data = record(Math.min(left, chunkSize));
          if (to) writeFileSync(out, data);
        }
        if (to) fsyncSync(out);
      } finally { if (to) closeSync(out); }
    }
    check(consumed === info.size, "Unexpected archive data.");
    const sha256 = digest.digest("hex");
    check(!expected || sha256 === expected, "Archive changed since verification.");
    return { ...summary, sha256 };
  }
}

function create(source, expected, out, key, keyFile) {
  check(lstatSync(out).isDirectory(), "Expected an existing output directory without links.");
  const prefix = path => (path.endsWith(sep) ? path : path + sep).toLowerCase();
  const inside = (dir, file) => prefix(file).startsWith(prefix(dir));
  check(!inside(source, keyFile) && !inside(source, out) && !inside(out, keyFile), "Separate key, source and archive storage.");
  const approved = snapshot(source, expected);
  const name = new Date().toISOString().replaceAll(":", "-") + "-" + randomUUID() + ".syp";
  const archive = join(out, name), temp = archive + ".partial";
  const fd = openSync(temp, "wx", 0o600);
  try {
    try { seal(fd, name, key, source, approved); } finally { closeSync(fd); }
    const summary = inspect(temp, name, key);
    linkSync(temp, archive); // Atomic publication, never replaces a version.
    return { archive, ...summary };
  } finally { unlinkSync(temp); }
}

function readKey(keyFile) {
  return input(keyFile, (fd, info) => {
    check(info.size <= 66 && (process.platform === "win32" || !(info.mode & 0o077)), "Expected a private key file.");
    const text = read(fd, info.size).toString("utf8").trim();
    check(hex.test(text), "Expected a 64-hex recovery key.");
    return Buffer.from(text, "hex");
  });
}

export function publishedVersions(directory) {
  const dir = local(directory);
  check(lstatSync(dir).isDirectory(), "Expected a versions directory without links.");
  return readdirSync(dir).filter(name => name.endsWith(".syp")).sort().map(name => join(dir, name));
}

export function openVerifiedArchive(path, keyFile) {
  const file = local(path);
  return inspect(file, basename(file), readKey(local(keyFile)), { retain: true });
}

function main([command, ...args]) {
  const flags = new Map();
  for (let i = 0; i < args.length; i += 2) {
    check(args[i].startsWith("--") && !flags.has(args[i]) && args[i + 1], "Expected unique option/value pairs.");
    flags.set(args[i], args[i + 1]);
  }
  const path = name => {
    check(flags.has(name), "Missing " + name);
    return local(flags.get(name));
  };
  const keyFile = path("--key-file");
  if (command === "keygen" && flags.size === 1) {
    writeFileSync(keyFile, randomBytes(32).toString("hex") + "\n", { flag: "wx", mode: 0o600 });
    return { generated: true };
  }
  const key = readKey(keyFile);
  if (command === "create" && flags.size === 3 + Number(flags.has("--sha256"))) {
    return create(path("--approved-snapshot"), flags.get("--sha256"), path("--out"), key, keyFile);
  }
  check((command === "verify" && flags.size === 2) || (command === "restore" && flags.size === 3), "Invalid command or options.");
  const archive = path("--archive");
  const summary = inspect(archive, basename(archive), key);
  if (command === "verify") return { archive, ...summary };
  const to = path("--to");
  return { archive, to, ...inspect(archive, basename(archive), key, { to, expected: summary.sha256 }) };
}

if (import.meta.main ?? (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url)) {
  try { console.log(JSON.stringify(main(process.argv.slice(2)))); }
  catch (error) { console.error("Peer backup failed:", error.code || error.message); process.exitCode = 1; }
}
