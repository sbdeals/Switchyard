import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeFileSync } from "node:fs";
import { dirname, parse, resolve, sep } from "node:path";

import { UserError } from "./errors.js";

type ByteLimit = 65536 | 131072;

/** Local paths only. Reject UNC names, device paths, alternate streams and traversal before I/O. */
function plannerPath(path: string): string {
  const windows = process.platform === "win32";
  const name = windows ? path.replace(/^[a-z]:[\\/]/i, "") : path;
  if (!name.trim() || path.length > 4096 || /^[\\/]{2}|[\\/]$/.test(path) ||
      /[:\x00-\x1f\x7f]/.test(name) || (!windows && name.includes("\\"))) {
    throw new Error();
  }
  for (const part of name.split(/[\\/]/)) {
    if (part === ".." || (windows && part !== "." && (/[. ]$/.test(part) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)))) throw new Error();
  }
  const target = resolve(path);
  if (/^[\\/]{2}/.test(target)) throw new Error();
  // Walk down from the root so a symlink cannot silently redirect a parent.
  const { root } = parse(target);
  let parent = root;
  for (const part of dirname(target).slice(root.length).split(sep)) {
    parent = resolve(parent, part);
    if (!lstatSync(parent).isDirectory()) throw new Error();
  }
  return target;
}

export function readPlannerFile(path: string, maxBytes: ByteLimit = 65536): string {
  try {
    const target = plannerPath(path);
    const expected = lstatSync(target);
    if (!expected.isFile() || expected.size > maxBytes) throw new Error();
    const fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.dev !== expected.dev || stat.ino !== expected.ino || stat.size > maxBytes) {
        throw new Error();
      }
      // A file may grow after fstat. Read at most one byte past the limit.
      const bytes = Buffer.alloc(maxBytes + 1);
      let length = 0;
      while (length <= maxBytes) {
        const count = readSync(fd, bytes, length, bytes.length - length, null);
        if (!count) return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
        length += count;
      }
      throw new Error();
    } finally {
      closeSync(fd);
    }
  } catch {
    // Never echo the filename, OS error or file contents.
    throw new UserError("Use a local UTF-8 file without symlinks or parent traversal, up to " + maxBytes / 1024 + " KiB.");
  }
}

export function writePlannerFile(path: string, content: string, maxBytes: ByteLimit = 65536): void {
  try {
    if (Buffer.byteLength(content) > maxBytes) throw new Error();
    writeFileSync(plannerPath(path), content, { flag: "wx", mode: 0o600 });
  } catch {
    throw new UserError("Could not create the plan. Choose a new local file in a writable directory without symlinks or parent traversal.");
  }
}
