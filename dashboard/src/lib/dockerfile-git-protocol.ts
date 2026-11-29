import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { DockerfileDetectionError } from "./dockerfile-git-http";

const MAX_EXPANDED_BYTES = 16 * 1024 * 1024;
const invalid = () => new DockerfileDetectionError("invalid Git protocol response");
const oversized = () => new DockerfileDetectionError("repository response exceeded the size limit");

export function gitPacket(value: string | Buffer): Buffer {
  const data = Buffer.isBuffer(value) ? value : Buffer.from(value);
  if (data.length > 65516) throw invalid();
  return Buffer.concat([Buffer.from((data.length + 4).toString(16).padStart(4, "0")), data]);
}

export function gitPackets(data: Buffer): (Buffer | null)[] {
  const result: (Buffer | null)[] = [];
  for (let offset = 0; offset < data.length;) {
    const header = data.subarray(offset, offset + 4).toString("ascii");
    if (!/^[0-9a-f]{4}$/i.test(header)) throw invalid();
    const size = parseInt(header, 16);
    offset += 4;
    if (size <= 2) { result.push(null); continue; }
    if (size < 4 || size > 65520 || offset + size - 4 > data.length) throw invalid();
    result.push(data.subarray(offset, offset + size - 4));
    offset += size - 4;
  }
  return result;
}

export function gitCommand(command: string, args: string[], format: "sha1" | "sha256" = "sha1"): Buffer {
  return Buffer.concat([
    gitPacket(`command=${command}\n`),
    ...(format === "sha256" ? [gitPacket("object-format=sha256\n")] : []),
    Buffer.from("0001"), ...args.map((arg) => gitPacket(`${arg}\n`)), Buffer.from("0000"),
  ]);
}

export function extractGitPack(data: Buffer): Buffer {
  let inPack = false;
  const parts: Buffer[] = [];
  for (const packet of gitPackets(data)) {
    if (!packet) continue;
    if (!inPack) {
      if (packet.toString() === "packfile\n") inPack = true;
      if (packet.toString().startsWith("ERR ")) throw new DockerfileDetectionError("Git server refused the file request");
      continue;
    }
    if (packet[0] === 1) parts.push(packet.subarray(1));
    else if (packet[0] !== 2) throw new DockerfileDetectionError("Git server refused the file request");
  }
  if (!inPack || !parts.length) throw invalid();
  return Buffer.concat(parts);
}

type GitObject = { type: number; data: Buffer };
type PackedObject = { offset: number; type: number; data: Buffer; baseOffset?: number; baseId?: string };

function applyDelta(base: Buffer, delta: Buffer): Buffer {
  let cursor = 0;
  const readByte = () => {
    if (cursor >= delta.length) throw invalid();
    return delta[cursor++];
  };
  const size = () => {
    let value = 0;
    for (let shift = 0; shift <= 49; shift += 7) {
      const byte = readByte();
      value += (byte & 127) * 2 ** shift;
      if (!(byte & 128)) {
        if (!Number.isSafeInteger(value) || value > MAX_EXPANDED_BYTES) throw oversized();
        return value;
      }
    }
    throw invalid();
  };
  if (size() !== base.length) throw invalid();
  const targetSize = size();
  const output = Buffer.alloc(targetSize);
  let written = 0;
  while (cursor < delta.length) {
    const op = readByte();
    if (!op) throw invalid();
    let chunk: Buffer;
    if (op & 128) {
      let offset = 0;
      let length = 0;
      for (let n = 0; n < 4; n++) if (op & (1 << n)) offset += readByte() * 2 ** (8 * n);
      for (let n = 0; n < 3; n++) if (op & (1 << (4 + n))) length += readByte() * 2 ** (8 * n);
      if (!length) length = 65536;
      if (offset + length > base.length) throw invalid();
      chunk = base.subarray(offset, offset + length);
    } else {
      if (cursor + op > delta.length) throw invalid();
      chunk = delta.subarray(cursor, cursor + op);
      cursor += op;
    }
    if (written + chunk.length > targetSize) throw invalid();
    chunk.copy(output, written);
    written += chunk.length;
  }
  if (written !== targetSize) throw invalid();
  return output;
}

/** Small read-only PACK decoder: no filesystem, checkout, hooks, or external bases. */
export function readGitPack(pack: Buffer, format: "sha1" | "sha256" = "sha1"): Map<string, GitObject> {
  const hashBytes = format === "sha1" ? 20 : 32;
  if (pack.length < 12 + hashBytes || pack.toString("ascii", 0, 4) !== "PACK" ||
    ![2, 3].includes(pack.readUInt32BE(4))) throw invalid();
  const count = pack.readUInt32BE(8);
  if (count > 10000) throw oversized();
  const end = pack.length - hashBytes;
  if (!createHash(format).update(pack.subarray(0, end)).digest().equals(pack.subarray(end))) throw invalid();
  let cursor = 12;
  let expanded = 0;
  const entries: PackedObject[] = [];
  const readByte = () => {
    if (cursor >= end) throw invalid();
    return pack[cursor++];
  };
  for (let n = 0; n < count; n++) {
    const offset = cursor;
    let byte = readByte();
    const type = (byte >> 4) & 7;
    if (![1, 2, 3, 4, 6, 7].includes(type)) throw invalid();
    let length = byte & 15;
    let shift = 4;
    while (byte & 128) {
      byte = readByte();
      length += (byte & 127) * 2 ** shift;
      shift += 7;
      if (shift > 53 || length > MAX_EXPANDED_BYTES) throw oversized();
    }
    let baseOffset: number | undefined;
    let baseId: string | undefined;
    if (type === 6) {
      byte = readByte();
      let distance = byte & 127;
      let steps = 0;
      while (byte & 128) {
        byte = readByte();
        distance = (distance + 1) * 128 + (byte & 127);
        if (++steps > 7 || distance > offset) throw invalid();
      }
      baseOffset = offset - distance;
      if (distance === 0 || baseOffset < 12) throw invalid();
    } else if (type === 7) {
      if (cursor + hashBytes > end) throw invalid();
      baseId = pack.subarray(cursor, cursor + hashBytes).toString("hex");
      cursor += hashBytes;
    }
    if (expanded + length > MAX_EXPANDED_BYTES) throw oversized();
    let inflated: { buffer: Buffer; engine: { bytesWritten: number } };
    try {
      inflated = inflateSync(pack.subarray(cursor, end), { info: true, maxOutputLength: Math.max(1, length) }) as unknown as typeof inflated;
    } catch { throw invalid(); }
    if (inflated.buffer.length !== length || !inflated.engine.bytesWritten) throw invalid();
    cursor += inflated.engine.bytesWritten;
    expanded += length;
    entries.push({ offset, type, data: inflated.buffer, baseOffset, baseId });
  }
  if (cursor !== end) throw invalid();
  const objects = new Map<string, GitObject>();
  const offsets = new Map<number, GitObject>();
  const names = ["", "commit", "tree", "blob", "tag"];
  let pending = entries;
  // Resolve forward REF_DELTA bases as well as backward OFS_DELTA chains.
  // The cap also bounds adversarial work and dependency depth.
  for (let pass = 0; pending.length && pass < 64; pass++) {
    const next: PackedObject[] = [];
    for (const entry of pending) {
      let object: GitObject;
      if (entry.type <= 4) object = entry;
      else {
        const base = entry.baseId ? objects.get(entry.baseId) : offsets.get(entry.baseOffset!);
        if (!base) { next.push(entry); continue; }
        const data = applyDelta(base.data, entry.data);
        expanded += data.length;
        if (expanded > MAX_EXPANDED_BYTES) throw oversized();
        object = { type: base.type, data };
      }
      const oid = createHash(format).update(`${names[object.type]} ${object.data.length}\0`).update(object.data).digest("hex");
      objects.set(oid, object);
      offsets.set(entry.offset, object);
    }
    if (next.length === pending.length) throw invalid();
    pending = next;
  }
  if (pending.length) throw invalid();
  return objects;
}

/** Walk only regular tree entries; symlinks and submodules are never followed. */
export function findGitFile(objects: Map<string, GitObject>, commitId: string, path: string, hashBytes = 20): string | undefined {
  const commit = objects.get(commitId);
  if (commit?.type !== 1) throw invalid();
  let treeId = /^tree ([a-f0-9]+)\n/.exec(commit.data.toString())?.[1];
  const parts = path.split("/");
  for (let index = 0; index < parts.length; index++) {
    const tree = treeId ? objects.get(treeId) : undefined;
    if (tree?.type !== 2) throw invalid();
    let found: { mode: string; oid: string } | undefined;
    for (let cursor = 0; cursor < tree.data.length;) {
      const space = tree.data.indexOf(32, cursor);
      const nul = tree.data.indexOf(0, space + 1);
      if (space < cursor || nul < space || nul + 1 + hashBytes > tree.data.length) throw invalid();
      const mode = tree.data.toString("ascii", cursor, space);
      const name = tree.data.toString("utf8", space + 1, nul);
      const oid = tree.data.subarray(nul + 1, nul + 1 + hashBytes).toString("hex");
      if (name === parts[index]) found = { mode, oid };
      cursor = nul + 1 + hashBytes;
    }
    if (!found) return undefined;
    if (index === parts.length - 1) return /^100[0-7]{3}$/.test(found.mode) ? found.oid : undefined;
    if (!/^0?40000$/.test(found.mode)) return undefined;
    treeId = found.oid;
  }
  return undefined;
}
