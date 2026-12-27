import { createHash } from "node:crypto";
import { once } from "node:events";
import { promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import type { Engine } from "./worker-apps.js";

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const MiB = 1024 * 1024;
const maxTar = 38 * MiB;
const maxArchive = 16 * MiB;

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error("Invalid app checkpoint.");
}

export function decodeBody(value: string, maxBytes: number) {
  check(value.length <= 4 * Math.ceil(maxBytes / 3));
  const bytes = Buffer.from(value, "base64");
  check(bytes.length <= maxBytes && bytes.toString("base64") === value);
  return bytes;
}

function octal(bytes: Buffer) {
  const digits = bytes.toString("latin1");
  check(/^[0-7]+\0 ?$/.test(digits));
  return parseInt(digits, 8);
}

// Only accept the BusyBox tar subset we write. In particular, no links,
// devices, sparse files, path traversal, pax overrides or ambiguous headers.
// Compare a sorted manifest after restore since directory order and directory
// mtimes can change. Neither the tar nor its entries ever touch the host FS.
function manifest(tar: Buffer) {
  check(tar.length <= maxTar && tar.length % 512 === 0);
  const entries = new Map<string, string>();
  let total = 0;
  let longName: string | undefined;
  let offset = 0;
  while (tar[offset]) {
    const header = tar.subarray(offset, offset + 512);
    const checksum = header.reduce((sum, byte, i) => sum + (i >= 148 && i < 156 ? 32 : byte), 0);
    check(checksum === octal(header.subarray(148, 156)) && header.toString("latin1", 257, 262) === "ustar");
    check(!header.subarray(157, 257).some(Boolean) && !header.subarray(345).some(Boolean));
    const size = octal(header.subarray(124, 136));
    const mode = octal(header.subarray(100, 108));
    const kind = String.fromCharCode(header[156]!);
    const name = header.toString("latin1", 0, 100).replace(/\0+$/, "");
    const data = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    check(offset <= tar.length && !name.includes("\0"));
    if (kind === "L") {
      check(!longName && name === "././@LongLink" && size > 1 && size <= 4096 && data.at(-1) === 0);
      longName = data.toString("latin1", 0, size - 1);
      continue;
    }
    const path = longName ?? name;
    longName = undefined;
    check(path.slice(0, 100) === name && path.startsWith("./") && !path.includes("\0"));
    const directory = kind === "5";
    check(directory ? size === 0 && path.endsWith("/") : kind === "0" && !path.endsWith("/"));
    const key = directory ? path.slice(0, -1) : path;
    check(entries.size < 4096 && !entries.has(key) && mode <= 0o777);
    if (!entries.size) check(key === "." && directory);
    else {
      const index = key.lastIndexOf("/");
      const leaf = key.slice(index + 1);
      check(leaf && leaf !== ".." && leaf !== "." && leaf.length <= 255 && entries.get(key.slice(0, index))?.startsWith("d"));
    }
    total += size;
    check(total <= 32 * MiB);
    entries.set(key, (directory ? "d" : "f" + createHash("sha256").update(data).digest("hex")) + ":" + mode);
  }
  check(entries.size && !longName && offset + 1024 <= tar.length && !tar.subarray(offset).some(Boolean));
  return JSON.stringify([...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

// The app is stopped or paused. Run the fixed archiver in the networkless
// helper, as the app UID, with only its anonymous volume writable. Treat even
// a warning (such as a skipped file) as a failed checkpoint.
async function transfer(engine: Engine, relay: string, signal: AbortSignal, restore?: Buffer) {
  signal.throwIfAborted();
  const child = engine.launch(["exec", "-i", "--user", "65532:65532", relay,
    ...(restore ? ["sh", "-c", "umask 000; exec tar -xof - -C /data"] : ["tar", "-cf", "-", "-C", "/data", "."])],
  { signal, timeout: 15_000 });
  const chunks: Buffer[] = [];
  let length = 0;
  let failed = false;
  child.stdout.on("data", (chunk: Buffer) => {
    length += chunk.length;
    if (length > (restore ? 0 : maxTar)) child.kill();
    else chunks.push(chunk);
  });
  child.stderr.on("data", () => { failed = true; });
  child.stdin.on("error", () => { failed = true; });
  child.stdin.end(restore);
  const [status] = await once(child, "close");
  check(status === 0 && !failed && length <= (restore ? 0 : maxTar));
  signal.throwIfAborted();
  return Buffer.concat(chunks, length);
}

function digest(tar: Buffer) {
  return createHash("sha256").update(tar).digest("hex");
}

export async function restoreData(engine: Engine, relay: string, signal: AbortSignal, archive: string) {
  const tar = await decompress(decodeBody(archive, maxArchive), { maxOutputLength: maxTar });
  const expected = manifest(tar);
  await transfer(engine, relay, signal, tar);
  check(manifest(await transfer(engine, relay, signal)) === expected);
  return digest(tar);
}

export async function snapshotData(engine: Engine, relay: string, signal: AbortSignal, previous?: string) {
  const tar = await transfer(engine, relay, signal);
  const hash = digest(tar);
  if (hash === previous) return { hash };
  manifest(tar);
  const archive = await compress(tar, { maxOutputLength: maxArchive });
  return { hash, archive: archive.toString("base64") };
}
