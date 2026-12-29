/**
 * Source code that comes as a folder: packed with `tar` by an assistant, looked
 * through here, and given to Dokploy as a zip, which builds it like a repository.
 */
import "server-only";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { crc32, deflateRaw, gunzip } from "node:zlib";
import { Refusal } from "../core/route";
import { parseDockerfileExposedPort } from "../dockerfile-port";
import type { BuildTypePatch } from "../dokploy";
import { recipeFor } from "./recipe";

const MB = 1024 * 1024;
/** next.config.ts cuts off a longer body. */
export const MOST_PACKED = 45 * MB;
const MOST = 250 * MB;
const MOST_FILES = 20_000;
const BLOCK = 512;

export interface Source {
  files: Map<string, Buffer>;
  /** Links, passwords and keys, by name: somebody has to know that they are missing. */
  leftOut: string[];
  /** Dokploy forgets that these may be executed. */
  scripts: string[];
  /** The same for the same files. */
  stamp: string;
}

/** What `tar` should not even pack. `unpackSource` leaves it out in any case. */
export const NOT_ONLINE = [".git", "node_modules", ".venv", "__pycache__", ".next"];
/** Editors and coding helpers keep their settings in some of these, often with a key. No app needs them. */
const UNWANTED = new Set([...NOT_ONLINE, ".svn", ".hg", ".vscode", ".idea", ".cursor", ".claude", ".codex", "__MACOSX", ".DS_Store", ".switchyard-trash"]);
/** Files and folders in which programs keep passwords. */
const PASSWORDS = /^\.(env.*|ssh|gnupg|aws|azure|kube|terraform|netrc|pgpass|my\.cnf|s3cfg|pypirc|git-credentials|dev\.vars|mcp\.json)$/i;
/**
 * The same for files that show their name: prod.env, id_rsa, a store of keys. Not for folders: one called credentials is a
 * part of the program. The public half of a key (id_rsa.pub) is for everybody, and prod.env.js is a program.
 */
const KEYS = new RegExp(`^(?!.*\\.(?:pub|[cm]?[jt]sx?)$)(?:${[
  ".+\\.env(?:\\..+)?", "(?:.*\\.)?htpasswd", "id_(?:rsa|dsa|ecdsa|ed25519)(?:[._-].+)?", ".+\\.(?:key|p12|pfx|jks|keystore|kdbx|ppk)",
  "(?:.*[._-])?credentials(?:\\.(?:json|csv))?", ".*accesskeys\\.csv", ".*service[._-]?account.*\\.json", "client_secrets?(?:[._-].*)?\\.json", "secrets?\\.(?:json|ya?ml|toml)", ".+\\.tfstate(?:\\..+)?", ".+\\.tfvars(?:\\.json)?",
].join("|")})$`, "i");
/** It has no password in it. */
const EXAMPLE = /\.(?:example|sample|template|dist)$|^(?:example|sample|template)\.env$/i;
/** These have settings for the build in them as well, so only those with a password stay out. */
const hasLogin = (name: string, data: Buffer) => /^\.(npmrc|yarnrc\.yml)$/i.test(name) && /_auth|_password|npmAuth/i.test(data.toString("latin1"));
const KEY_WORDS = ["PRIVATE KEY", "private_key", "privateKey", "PRIVATE_KEY", "PrivateKey", "refresh_token"];
/** The key itself has to follow: programs that work with keys have "BEGIN PRIVATE KEY" in them, too, and settings say where a key is or which variable has it. */
const KEY_INSIDE = /-----BEGIN [A-Z\d ]*PRIVATE KEY(?: BLOCK)?-----(?:\\[nrt]|[\s"'`+,]|[\w-]+: [^\n\\]*(?:\n|\\n))*[A-Za-z\d+/=]{32}|["'](?:private_key|privateKey|PRIVATE_KEY|PrivateKey|refresh_token)["']\s*:\s*["'](?=[^"'\s]*[a-z])(?=[^"'\s]*\d)[\w+/=-]{32}/;

/** What nobody but the owner may read. What is in a file says more than its name. */
export function isSecret(file: string, data: Buffer): boolean {
  const parts = file.split("/"), name = parts.at(-1)!;
  if (data.length <= MB && KEY_WORDS.some((word) => data.includes(word)) && KEY_INSIDE.test(data.toString("latin1"))) return true;
  if (parts.some((part) => PASSWORDS.test(part) && !EXAMPLE.test(part)) || /(?:^|\/)\.docker\/config\.json$/.test(file) || hasLogin(name, data)) return true;
  if (!KEYS.test(name) || EXAMPLE.test(name)) return false;
  // A presentation made with Keynote is a .key as well, and so is a public one.
  return !(/\.key$/i.test(name) && (data.toString("latin1", 0, 2) === "PK" || /BEGIN (?:PGP )?PUBLIC KEY/.test(data.toString("latin1", 0, 200))));
}

const broken = () => new Refusal("The archive is incomplete. Pack and send it again.");
const tooBig = () => new Refusal(`This is too much: at most ${MOST / MB} MB in ${MOST_FILES.toLocaleString("en")} files. Leave out what the app doesn't need to start.`);

async function unpacked(archive: Buffer): Promise<Buffer> {
  if (archive.length > MOST_PACKED) throw new Refusal(`This is too much: at most ${MOST_PACKED / MB} MB, packed. Leave out what the app doesn't need to start.`);
  if (archive[0] !== 0x1f || archive[1] !== 0x8b) return archive;
  return promisify(gunzip)(archive, { maxOutputLength: MOST + MB }).catch((error: NodeJS.ErrnoException) => {
    throw error.code === "ERR_BUFFER_TOO_LARGE" ? tooBig() : broken();
  });
}

const textAt = (block: Buffer, from: number, to: number) => {
  const end = block.indexOf(0, from);
  return block.toString("utf8", from, end >= from && end < to ? end : to);
};

/** "27 path=folder/a name.txt\n", as often as needed. */
function pathInPax(data: Buffer): string | undefined {
  for (let at = 0; at < data.length;) {
    const length = Number.parseInt(data.toString("latin1", at, at + 12), 10);
    if (!(length > 0)) return undefined;
    const [, key, value] = /^\d+ ([^=]+)=([^]*)\n$/.exec(data.toString("utf8", at, at + length)) ?? [];
    if (key === "path") return value;
    at += length;
  }
  return undefined;
}

interface Entry { name: string; type: string; executable: boolean; data: Buffer }

function* entriesOf(tar: Buffer): Generator<Entry> {
  let longName: string | undefined;
  for (let at = 0; at + BLOCK <= tar.length;) {
    const head = tar.subarray(at, at + BLOCK);
    if (head[0] === 0) return;
    if (head.toString("latin1", 257, 262) !== "ustar") throw new Refusal("This is not an archive made with tar.");
    const size = Number.parseInt(textAt(head, 124, 136).trim() || "0", 8);
    const data = tar.subarray(at + BLOCK, at + BLOCK + size);
    if (!(size >= 0) || data.length < size) throw broken();
    at += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    const type = String.fromCharCode(head[156] || 48);
    if (type === "L") longName = textAt(data, 0, data.length);
    else if (type === "x") longName = pathInPax(data) ?? longName;
    else if (type !== "g" && type !== "K") {
      const prefix = head.toString("latin1", 257, 263) === "ustar\0" ? textAt(head, 345, 500) : "";
      yield {
        name: longName ?? (prefix ? `${prefix}/` : "") + textAt(head, 0, 100), type, data,
        executable: (Number.parseInt(textAt(head, 100, 108), 8) & 0o100) !== 0,
      };
      longName = undefined;
    }
  }
}

export async function unpackSource(archive: Buffer): Promise<Source> {
  const tar = await unpacked(archive);
  const files = new Map<string, Buffer>();
  const leftOut: string[] = [];
  const scripts: string[] = [];
  let bytes = 0;
  for (const { name, type, data, executable } of entriesOf(tar)) {
    const parts = name.split("/").filter((part) => part && part !== ".");
    if (name.startsWith("/") || parts.includes("..") || /[\\\0]/.test(name)) throw new Refusal("This archive has files outside its own folder. Pack the folder itself.");
    if (type === "5" || parts.some((part) => UNWANTED.has(part) || part.startsWith("._"))) continue;
    const file = parts.join("/");
    if ((type !== "0" && type !== "7") || isSecret(file, data)) {
      leftOut.push(file);
      continue;
    }
    files.set(file, data);
    if (executable) scripts.push(file);
    if ((bytes += data.length) > MOST || files.size > MOST_FILES) throw tooBig();
  }
  if (!files.size) throw new Refusal(leftOut.length ? `Nothing in it can go online. ${aboutLeftOut(leftOut)}` : "There are no files in it.");
  const source = fromInside({ files, leftOut, scripts });
  return { ...source, stamp: stampOf(source.files) };
}

/** For whoever sent the folder. The app may need what is missing. */
export const aboutLeftOut = (names: readonly string[]): string => `Left out: ${names.slice(0, 20).join(", ")}${names.length > 20 ? ` and ${names.length - 20} more` : ""}. Links and files with passwords or keys don't go online. `
  + "If the app needs one of these files, let it read the text from a variable instead, and ask the owner for that with ask_for_secret.";

/** Somebody packed "shop" and not what is in it. */
function fromInside(source: Omit<Source, "stamp">): Omit<Source, "stamp"> {
  const [first] = source.files.keys();
  const root = first.slice(0, first.indexOf("/") + 1);
  if (!root || ![...source.files.keys()].every((name) => name.startsWith(root))) return source;
  const cut = (name: string) => (name.startsWith(root) ? name.slice(root.length) : name);
  return { files: new Map([...source.files].map(([name, data]) => [cut(name), data])), leftOut: source.leftOut.map(cut), scripts: source.scripts.map(cut) };
}

function stampOf(files: Source["files"]): string {
  const hash = createHash("sha256");
  for (const name of [...files.keys()].sort()) hash.update(JSON.stringify([name, createHash("sha256").update(files.get(name)!).digest("hex")]));
  return hash.digest("hex");
}

/** With one of these, index.html is only a part of the program. A package.json alone doesn't say so: see recipe.ts. */
const PROGRAM = ["bun.lock", "bun.lockb", "Procfile", "deno.json", "requirements.txt", "pyproject.toml", "main.py", "app.py", "go.mod", "Cargo.toml", "Gemfile", "composer.json", "index.php", "pom.xml", "build.gradle", "mix.exs"];

/** How Dokploy should make an app of it. `port`: where it will answer, if that is known. `recipe`: a Dockerfile to send along. */
export function buildOf(files: Source["files"]): { build: BuildTypePatch; port?: number; words: string; recipe?: string } {
  const dockerfile = files.get("Dockerfile");
  if (dockerfile) return { build: { buildType: "dockerfile" }, port: parseDockerfileExposedPort(dockerfile.toString("utf8")), words: "as its Dockerfile says" };
  const recipe = recipeFor(files);
  if (recipe) return { build: { buildType: "dockerfile" }, port: recipe.port, words: recipe.words, recipe: recipe.dockerfile };
  const isProgram = PROGRAM.some((name) => files.has(name));
  if (!isProgram && files.has("index.html")) return { build: { buildType: "static" }, port: 80, words: "as a website" };
  if (isProgram) return { build: { buildType: "nixpacks" }, words: "as a program" };
  throw new Refusal("I can't see how to start this. At the top of the folder there has to be an index.html, a Dockerfile, or a package.json with a start script (other languages: their usual file, like requirements.txt).");
}

export async function zipOf(files: Source["files"]): Promise<Buffer> {
  const body: Buffer[] = [];
  const index: Buffer[] = [];
  let at = 0;
  for (const [name, data] of files) {
    const title = Buffer.from(name, "utf8");
    const packed = await promisify(deflateRaw)(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    // The same 26 bytes stand in the list at the end. 0x800: names are UTF-8. 8: deflated. 0x21: 1 January 1980.
    const about = Buffer.alloc(26);
    [20, 0x800, 8, 0, 0x21].forEach((value, place) => about.writeUInt16LE(value, place * 2));
    [crc32(data), packed.length, data.length].forEach((value, place) => about.writeUInt32LE(value, 10 + place * 4));
    about.writeUInt16LE(title.length, 22);
    about.copy(head, 4);
    const line = Buffer.alloc(46);
    line.writeUInt32LE(0x02014b50, 0);
    line.writeUInt16LE(20, 4);
    about.copy(line, 6);
    line.writeUInt32LE(at, 42);
    body.push(head, title, packed);
    index.push(line, title);
    at += head.length + title.length + packed.length;
  }
  const list = Buffer.concat(index);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...body, list, end]);
}
