import { closeSync, constants, existsSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
const MAX_LOG_BYTES = 10485760;
const ROTATION_INTERVAL_MS = 1000;
function requireRegular(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    throw new Error("HTTP log/config files must be regular files without symlinks or hard links.");
  }
  return stat;
}
function createRegular(path, contents, mode = 0o600) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try { writeFileSync(fd, contents); fsyncSync(fd); } finally { closeSync(fd); }
}
function rotateLog(path, { maxBytes = MAX_LOG_BYTES, archive = true } = {}) {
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
if (process.argv[1] !== "rotate") throw new Error("Expected rotate.");
await runRotation(process.argv.slice(2)).catch((error) => { console.error(`HTTP log rotation failed${error.code ? ` (${error.code})` : ""}.`); process.exitCode = 1; });
