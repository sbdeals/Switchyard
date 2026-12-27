import "server-only";
import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { posix } from "node:path";
import { promisify } from "node:util";
import { crc32, deflateRaw } from "node:zlib";
import { containsSwitchyardCredential } from "../../credential-pattern";
import { parseDockerfileExposedPort } from "../../dockerfile-port";
import type { BuildTypePatch } from "../../dokploy";
import { detectFramework, presets } from "../../site-publisher/model";
import { AgentError } from "../errors";
import type { ToolContext, ToolInput } from "./contract";
import { ownerEntryAllowed, ownerFolders, readOwnerBytes, readOwnerIgnoreFile, resolveOwnerPath } from "./owner-paths";

// Match the public CLI's ceiling for both source bytes and the final ZIP.
const MAX_BYTES = 100 * 1024 * 1024;
const MAX_ENTRIES = 20_000;
const compress = promisify(deflateRaw);
type Files = Map<string, Buffer>;

function invalid(message: string): never { throw new AgentError(400, message); }
function tooLarge(): never { invalid("Publish at most 100 MiB in 20,000 files. Exclude generated or unused files."); }

/** Never publish a value masked in the review. Inspect a UTF-8 view of each
 * payload, including binary assets, but archive only the original bytes.
 * Overlap windows at the tool redactor's 512 KiB limit to catch split values. */
function checkPublicFiles(files: Files, ctx: ToolContext) {
  const window = 512 * 1024;
  const blocked = () => invalid("Remove private values from the published file names and contents.");
  for (const [path, data] of files) {
    if (ctx.redact(path) !== path) blocked();
    for (let start = 0; start < data.length; start += window / 2) {
      ctx.signal.throwIfAborted();
      const text = data.toString("utf8", start, start + window);
      if (ctx.redact(text) !== text || containsSwitchyardCredential(text) ||
          /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|\b(?:sk-(?:proj-)?|[rs]k_live_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AKIA|ASIA|AIza|npm_)[\w.-]{16,}/.test(text) ||
          /\b(?:private[_-]?key|refresh[_-]?token|access[_-]?token|api[_-]?key|password|client[_-]?secret)["']?\s*[:=]\s*["'][\w+/=-]{8,}["']/i.test(text)) blocked();
      if (start + window >= data.length) break;
    }
  }
}

function sensitiveName(name: string) {
  return /(?:^|[._-])(?:credentials?|secrets?|service[_-]?account|accesskeys|htpasswd)(?:[._-]|$)/i.test(name) ||
    /\.(?:env|tfstate|tfvars|jks|keystore|kdbx|ppk)(?:\.|$)/i.test(name);
}

function pageFiles({ html, files }: ToolInput): Files {
  if (typeof html !== "string" || html.length > 400_000 || !/<[a-z!][^>]*>/i.test(html)) {
    invalid("Supply the complete page as HTML.");
  }
  if (files !== undefined && (!files || typeof files !== "object" || Array.isArray(files))) {
    invalid("Additional files must be a mapping of relative paths to text.");
  }
  const assets: Files = new Map([["index.html", Buffer.from(html)]]);
  let length = 0;
  for (const [name, text] of Object.entries(files ?? {})) {
    if (typeof text !== "string" || !/^(?:[\w-]+\/){0,3}[\w-]+\.(?:html|css|m?js|json|svg|txt|xml|webmanifest)$/i.test(name) ||
        name.toLowerCase() === "index.html" || !name.split("/").every(part => ownerEntryAllowed(part) && !sensitiveName(part))) {
      invalid("Use relative web asset names like style.css. Supply index.html in the HTML field.");
    }
    length += name.length + text.length;
    if (length > 400_000 || assets.size >= MAX_ENTRIES) invalid("Additional page files exceed the size limit.");
    assets.set(name, Buffer.from(text));
  }
  return assets;
}

type Ignore = (file: string, directory: boolean) => boolean;
function ignoreFile(text: string, base: string, docker = false): Ignore {
  const rules = text.split(/\r?\n/).flatMap(raw => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return [];
    const negate = line.startsWith("!");
    const value = line.slice(negate ? 1 : 0);
    const pattern = value.replace(/^\//, "").replace(/\/$/, "");
    const anchored = docker || value.startsWith("/") || pattern.includes("/");
    return [{ pattern, negate, anchored, directories: !docker && value.endsWith("/") }];
  });
  return (file, directory) => {
    const relative = file.slice(base.length);
    let skip = false;
    for (const rule of rules) {
      if (rule.directories && !directory) continue;
      if (posix.matchesGlob(rule.anchored ? relative : posix.basename(relative), rule.pattern)) skip = !rule.negate;
    }
    return skip;
  };
}

function folderRef(tool: string, input: ToolInput, ctx: ToolContext): string {
  if (tool === "publish_folder") {
    if (typeof input.folder !== "string" || !input.folder.trim() || input.folder.length > 400) {
      invalid("Select a shared folder using its name or a path inside it.");
    }
    return input.folder;
  }
  if (tool !== "deploy_folder" || input.folder !== undefined) invalid("Use publish_folder to select an explicit path.");
  // A server-side working directory could contain dashboard code or credentials.
  // Only use a root explicitly shared with this project.
  const roots = ownerFolders(ctx);
  const choices = roots.length === 1 ? roots : roots.filter(root => root.name === input.name);
  if (choices.length !== 1) invalid("Choose one shared project folder with publish_folder.");
  return choices[0].name;
}

async function folderFiles(root: string, ctx: ToolContext) {
  const files: Files = new Map();
  let bytes = 0, omitted = 0, count = 0;
  const docker = ignoreFile(await readOwnerIgnoreFile(ctx, root, "Dockerfile.dockerignore") ||
    await readOwnerIgnoreFile(ctx, root, ".dockerignore"), "", true);
  async function walk(ref: string, prefix: string, inherited: Ignore[]) {
    ctx.signal.throwIfAborted();
    const ignored = [...inherited, ignoreFile(await readOwnerIgnoreFile(ctx, ref, ".gitignore"), prefix)];
    const directory = await resolveOwnerPath(ctx, ref, "directory");
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      ctx.signal.throwIfAborted();
      const file = prefix + entry.name;
      if (!ownerEntryAllowed(entry.name) || /^(?:node_modules|__pycache__|venv|Dockerfile\.dockerignore)$/i.test(entry.name) ||
          (entry.isFile() && sensitiveName(entry.name) && !/\.[cm]?[jt]sx?$/i.test(entry.name)) ||
          (!entry.isDirectory() && !entry.isFile()) || ignored.some(skip => skip(file, entry.isDirectory())) ||
          (file !== "Dockerfile" && docker(file, entry.isDirectory()))) {
        omitted++;
        continue;
      }
      if (++count > MAX_ENTRIES) tooLarge();
      const child = ref + "/" + entry.name;
      if (entry.isDirectory()) {
        await walk(child, file + "/", ignored);
        continue;
      }
      const data = await readOwnerBytes(ctx, child, MAX_BYTES - bytes);
      if ((bytes += data.length) > MAX_BYTES) tooLarge();
      files.set(file, data);
    }
  }
  await walk(root, "", []);
  return { files, omitted };
}

function builder(files: Files): { build: BuildTypePatch; port?: number } {
  const dockerfile = files.get("Dockerfile");
  if (dockerfile) return {
    build: { buildType: "dockerfile", dockerfile: "Dockerfile", dockerContextPath: "." },
    port: parseDockerfileExposedPort(dockerfile.toString("utf8")),
  };
  const names = [...files.keys()];
  const manifest = files.get("package.json");
  if (manifest) {
    let dependencies: string[];
    try {
      const pkg = JSON.parse(manifest.toString("utf8"));
      dependencies = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})];
    } catch { invalid("Check package.json before publishing."); }
    const framework = detectFramework(names, dependencies);
    if (framework === "vite" || framework === "astro") {
      return { build: { buildType: "nixpacks", publishDirectory: presets[framework].output, isStaticSpa: framework === "vite" }, port: 80 };
    }
    return { build: { buildType: "nixpacks" } };
  }
  if (["requirements.txt", "pyproject.toml", "Pipfile", "go.mod", "Cargo.toml", "Gemfile", "composer.json", "pom.xml", "build.gradle"]
    .some(file => files.has(file))) return { build: { buildType: "nixpacks" } };
  // As in the CLI, never make a mixed source directory a static document root.
  if (files.has("index.html") && names.every(file =>
    /\.(?:html|css|m?js|png|jpe?g|ico|gif|svg|webp|avif|mp3|mp4|m4a|ogg|ogv|wav|webm|woff2?|webmanifest)$/i.test(file) &&
    !/(?:^|[^a-z0-9])(?:config|configuration|env|credentials?|secrets?)(?:$|[^a-z0-9])/i.test(file))) {
    return { build: { buildType: "static" }, port: 80 };
  }
  invalid("Choose a folder with a Dockerfile, a supported application manifest, or index.html and only public web assets.");
}

/** Deterministic root-relative ZIP. Use the same wire format as the public CLI.
 * Only bytes already read through the owner's folder checks enter the archive. */
async function archive(files: Files, signal: AbortSignal) {
  const content: Buffer[] = [], directory: Buffer[] = [];
  let offset = 0, size = 0;
  for (const [path, bytes] of files) {
    signal.throwIfAborted();
    const name = Buffer.from(path);
    if (name.length > 0xffff) tooLarge();
    const compressed = await compress(bytes);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6); // UTF-8
    header.writeUInt16LE(8, 8); // DEFLATE
    header.writeUInt16LE(33, 12); // 1980-01-01
    header.writeUInt32LE(crc32(bytes), 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    header.copy(central, 6, 4);
    central.writeUInt32LE(offset, 42);
    content.push(header, name, compressed);
    directory.push(central, name);
    offset += header.length + name.length + compressed.length;
    size += central.length + name.length;
    if (offset + size + 22 > MAX_BYTES) tooLarge();
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...content, ...directory, end]);
}

export async function publicationSource(tool: string, input: ToolInput, ctx: ToolContext) {
  try {
    const page = tool === "publish_page";
    const root = page ? "" : folderRef(tool, input, ctx);
    const { files, omitted } = page ? { files: pageFiles(input), omitted: 0 } : await folderFiles(root, ctx);
    checkPublicFiles(files, ctx);
    const { build, port } = page ? { build: { buildType: "static" as const }, port: 80 } : builder(files);
    const zip = await archive(files, ctx.signal);
    const stamp = createHash("sha256").update(root).update("\0").update(zip).digest("hex");
    return { zip, stamp, count: files.size, omitted, build, port };
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (error instanceof AgentError) throw error;
    // File system and manifest errors can contain absolute paths and source.
    invalid("Could not safely pack the selected files. Check folder permissions, file sizes and ignore rules.");
  }
}
