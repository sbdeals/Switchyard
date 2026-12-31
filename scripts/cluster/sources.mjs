// The host owns this allowlist. A peer never supplies a filesystem path or a command.
import * as fs from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { backup, DatabaseSync } from "node:sqlite";

const MiB = 1024 ** 2, maxBytes = 4 * 1024 * MiB, maxItems = 10_000;
const check = (ok, message = "Invalid project archive.") => { if (!ok) throw Error(message); };
const digest = () => createHash("sha256");
const execute = promisify(execFile);
const runDocker = async (...args) => (await execute(...args)).stdout;
const unsafe = /[\x00-\x1f<>:"/\\|?*]|[. ]$|^(con|prn|aux|nul|com\d|lpt\d) *(\.|$)/i;
const generated = /^(?:\.git|\.hg|\.svn|node_modules|\.next|\.nuxt|\.turbo|\.cache|\.venv|__pycache__|build|dist|target|coverage)$|\.(?:syp|pyc|partial|tmp|tsbuildinfo)$/i;
// Launchers, editors and MCP clients can embed a complete environment in these files.
// This boundary applies to explicit files and tracked code as well as directory walks.
const privateConfig = /^(?:\.ssh|\.aws|\.azure|\.gnupg|\.docker|\.kube|\.config|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.htpasswd|\.envrc|\.(?:mcp|claude|codex|cursor|windsurf|vscode|idea)(?:\..*)?|(?:claude_desktop_config|mcp(?:[._-](?:config|settings))?)\.(?:jsonc?|toml|ya?ml)|id_(?:rsa|dsa|ecdsa|ed25519)(?:[._].*)?)$|\.env(?:\..*)?$|\.(?:pem|ppk|p12|pfx|key|jks)$/i;
const sensitiveName = /(?:^|[._-])(?:secrets?|credentials?|private[-_]?key|api[-_]?key|service[-_]?account|tokens?|passwords?)(?:[._-]|$)/i;
const excluded = name => privateConfig.test(name) || generated.test(name) || sensitiveName.test(name);
const database = /\.(?:db|sqlite3?)(?:-wal|-shm|-journal)?$|-(?:wal|shm|journal)$/i;

function local(path) {
  check(typeof path === "string" && isAbsolute(path) && !/^(?:\\\\|\/\/)|(?:^|[\\/])\.\.(?:[\\/]|$)|[\0\r\n]/.test(path)
    && !path.slice(process.platform === "win32" ? 2 : 0).includes(":"), "Expected an absolute local path without traversal.");
  const full = resolve(path);
  const file = process.platform === "darwin" ? full.replace(/^\/(tmp|var)\//, "/private/$1/") : full;
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    check(fs.lstatSync(dir).isDirectory(), "Linked source or destination parent.");
  }
  return file;
}

function regular(path) {
  const stat = fs.lstatSync(local(path));
  check(stat.isFile() && stat.nlink === 1, "Expected a regular file without links.");
  return stat;
}

function input(path, fn) {
  const before = regular(path);
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const same = s => check(s.ino === before.ino && s.dev === before.dev && s.size === before.size &&
      s.ctimeMs === before.ctimeMs && s.mtimeMs === before.mtimeMs && s.nlink === 1, "Source changed during export.");
    same(fs.fstatSync(fd));
    const result = fn(fd, before);
    same(fs.fstatSync(fd));
    same(regular(path));
    return result;
  } finally { fs.closeSync(fd); }
}

function output(path, fn, mode = 0o600) {
  const fd = fs.openSync(local(path), "wx", mode);
  try {
    const result = fn(fd);
    fs.fsyncSync(fd);
    return result;
  } finally { fs.closeSync(fd); }
}

function read(fd, size) {
  const data = Buffer.allocUnsafe(size);
  for (let n = 0; n < size;) {
    const count = fs.readSync(fd, data, n, size - n);
    check(count, "Truncated project data.");
    n += count;
  }
  return data;
}

function transfer(fd, size, out, plain = false) {
  const hash = digest();
  for (let left = size; left > 0; left -= MiB) {
    const data = read(fd, Math.min(MiB, left));
    if (plain && left === size) check(!data.subarray(0, 16).equals(Buffer.from("SQLite format 3\0")), "Select SQLite databases separately.");
    hash.update(data);
    if (out !== undefined) fs.writeFileSync(out, data);
  }
  return hash.digest("hex");
}

async function sqlite(source, path) {
  const before = regular(source);
  check(before.size > 0 && before.size <= maxBytes, "Empty or oversized SQLite source.");
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (fs.lstatSync(source + suffix, { throwIfNoEntry: false })) regular(source + suffix);
  }
  output(path, () => {});
  const db = new DatabaseSync(source, { readOnly: true, timeout: 5_000 });
  try {
    const after = regular(source);
    check(before.ino === after.ino && before.dev === after.dev, "SQLite source changed.");
    const until = Date.now() + 300_000;
    const pageSize = db.prepare("PRAGMA page_size").get().page_size;
    await backup(db, path, { rate: 256, progress({ totalPages }) {
      check(totalPages * pageSize <= maxBytes && Date.now() < until, "SQLite export exceeded its limit.");
    } });
  } finally { db.close(); }
  check(regular(path).size <= maxBytes, "Oversized SQLite snapshot.");
  const copy = new DatabaseSync(path);
  try {
    copy.exec("PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE");
    check(copy.prepare("PRAGMA integrity_check(1)").get()?.integrity_check === "ok", "SQLite snapshot failed its integrity check.");
  } finally { copy.close(); }
}

// A deterministic subset of POSIX ustar. Exact header comparison on restore rules
// out links, extended records, device nodes, special modes and alternate names.
const zeros = Buffer.alloc(1024), padding = size => zeros.subarray(0, (512 - size % 512) % 512);
const manifest = "switchyard-project.json";
function header(path, size, mode) {
  const h = Buffer.alloc(512), oct = (n, digits) => n.toString(8).padStart(digits, "0") + "\0";
  let split = -1;
  while (Buffer.byteLength(path.slice(split + 1)) > 100) {
    split = path.indexOf("/", split + 1);
    check(split > 0 && Buffer.byteLength(path.slice(0, split)) <= 155, "Project path too long for a portable archive.");
  }
  h.write(path.slice(split + 1));
  if (split > 0) h.write(path.slice(0, split), 345);
  h.write(oct(mode, 7) + oct(0, 7) + oct(0, 7) + oct(size ?? 0, 11) + oct(0, 11), 100);
  h.fill(32, 148, 156);
  h.write(size === null ? "5" : "0", 156);
  h.write("ustar\0" + "00", 257);
  h.write(oct(h.reduce((sum, byte) => sum + byte, 0), 6) + " ", 148);
  return h;
}

// The folder policy omits files that might be credentials. A Git checkout also
// contains code about credentials (including its tests) and a tracked Mac build input.
function omitted(path, repository) {
  const name = path.split("/").at(-1);
  if (!repository) return excluded(name);
  if (privateConfig.test(name)) return true;
  if (generated.test(name)) return path !== "desktop/build";
  return sensitiveName.test(name) && !/^(?![.]|(?:secrets?|credentials?|api[-_]?key|private[-_]?key|service[-_]?account|passwords?)\.(?!test\.))[^/]+\.[cm]?[jt]sx?$/i.test(name);
}

function portable(name) {
  check(name && !unsafe.test(name) && !database.test(name) && !name.includes("\uFFFD"), "Unsafe project entry. Select databases separately as SQLite.");
}

/** Only Git names the files. Open the actual working bytes, including unstaged edits.
 * No hooks, parent discovery, network fetches, shell, pathspecs or untracked files. */
async function tracked(source) {
  check(fs.lstatSync(source).isDirectory(), "Expected a Git checkout.");
  const git = join(source, ".git");
  const metadata = fs.lstatSync(git);
  check(metadata.isDirectory() || (metadata.isFile() && metadata.nlink === 1), "Missing or linked Git metadata.");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0",
    GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" });
  async function list(...flags) {
    const args = ["--no-pager", "--git-dir=" + git, "--work-tree=" + source, "-c", "core.fsmonitor=false",
      "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", "ls-files", "--full-name", "--cached", "-z", ...flags, "--"];
    const { stdout } = await execute("git", args, { shell: false, windowsHide: true, env, timeout: 30_000,
      maxBuffer: 8 * MiB, encoding: "buffer" });
    const lines = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdout).split("\0");
    check(lines.pop() === "" && lines.length <= maxItems, "Invalid or oversized repository index.");
    return lines;
  }
  const ignored = new Set(await list("--ignored", "--exclude-standard"));
  const dirs = new Map([["", new Map()]]);
  let skipped = 0;
  for (const row of await list("--stage")) {
    const match = /^(100644|100755) [a-f0-9]{40,64} 0\t(.+)$/.exec(row);
    check(match, "A tracked path is a link, a submodule or unresolved.");
    const [, mode, path] = match, parts = path.split("/");
    check(parts.length <= 32, "Repository is too deep.");
    parts.forEach(portable);
    if (ignored.has(path) || (path.startsWith("desktop/build/") && path !== "desktop/build/entitlements.mac.plist")
      || parts.some((_, i) => omitted(parts.slice(0, i + 1).join("/"), true))) {
      skipped++;
      continue;
    }
    let prefix = "";
    for (const [i, part] of parts.entries()) {
      const folder = i < parts.length - 1, entries = dirs.get(prefix);
      check(!entries.has(part) || (folder && entries.get(part) === null), "Conflicting repository paths.");
      entries.set(part, folder ? null : mode);
      if (folder) {
        prefix += part + "/";
        if (!dirs.has(prefix)) dirs.set(prefix, new Map());
      }
    }
  }
  return { dirs, skipped };
}

function project(source, out, repository) {
  let bytes = 0, files = 0, visited = 0;
  let skipped = repository?.skipped ?? 0;
  const entries = [];
  function walk(dir, prefix, depth) {
    check(depth <= 32, "Project is too deep.");
    const before = fs.lstatSync(local(dir));
    check(before.isDirectory(), "Expected an approved folder without links.");
    const names = new Set();
    const trackedEntries = repository?.dirs.get(prefix);
    check(!repository || trackedEntries, "Unexpected repository directory.");
    for (const name of (trackedEntries ? [...trackedEntries.keys()] : fs.readdirSync(dir)).sort()) {
      check(++visited <= maxItems, "Project has too many entries.");
      if (!repository && omitted(name, false)) { skipped++; continue; }
      portable(name);
      const fold = name.normalize("NFC").toLowerCase();
      check(!names.has(fold), "Project names collide on another operating system.");
      names.add(fold);
      const path = prefix + name, source = join(dir, name);
      check(path.toLowerCase() !== manifest, "Reserved project manifest name.");
      const folder = fs.lstatSync(source).isDirectory();
      check(!trackedEntries || folder === (trackedEntries.get(name) === null), "Tracked file or directory was replaced.");
      if (folder) {
        fs.writeFileSync(out, header(path, null, 0o700));
        entries.push({ path, size: null });
        walk(source, path + "/", depth + 1);
      } else input(source, (fd, { size, mode }) => {
        check((bytes += size) <= maxBytes, "Project is too large.");
        const executable = trackedEntries ? trackedEntries.get(name) === "100755" : !!(mode & 0o111);
        fs.writeFileSync(out, header(path, size, executable ? 0o700 : 0o600));
        entries.push({ path, size, executable, sha256: transfer(fd, size, out, true) });
        fs.writeFileSync(out, padding(size));
        files++;
      });
    }
    const after = fs.lstatSync(local(dir));
    check(before.ino === after.ino && before.dev === after.dev && before.mtimeMs === after.mtimeMs, "Project changed during export.");
  }
  walk(source, "", 1);
  check(files, "No eligible files in this project.");
  const data = Buffer.from(JSON.stringify({ version: 1, entries }));
  check(data.length <= 8 * MiB, "Project manifest too large.");
  fs.writeFileSync(out, Buffer.concat([header(manifest, data.length, 0o600), data, padding(data.length), zeros]));
  return skipped;
}

function unpack(fd, length, to) {
  let bytes = 0, files = 0;
  const entries = [], names = new Set(), dirs = new Set(["."]);
  while (true) {
    const h = read(fd, 512);
    const field = (at, size) => h.toString("utf8", at, at + size).split("\0")[0];
    const path = [field(345, 155), field(0, 100)].filter(Boolean).join("/");
    const size = h[156] === 53 ? null : parseInt(field(124, 12), 8);
    const mode = parseInt(field(100, 8), 8);
    check((size === null || (Number.isSafeInteger(size) && size >= 0 && size <= maxBytes))
      && (mode === 0o600 || mode === 0o700) && h.equals(header(path, size, mode)));
    if (path === manifest) {
      check(files && size !== null && size <= 8 * MiB && mode === 0o600);
      check(read(fd, size).equals(Buffer.from(JSON.stringify({ version: 1, entries }))), "Project manifest or checksum mismatch.");
      check(read(fd, padding(size).length).equals(padding(size)) && read(fd, 1024).equals(zeros));
      check(fs.readSync(fd, Buffer.alloc(1), 0, 1) === 0 && length % 512 === 0);
      return { files, bytes };
    }
    const parts = path.split("/");
    parts.forEach(portable);
    check(!omitted(path, true) && (!path.startsWith("desktop/build/") || path === "desktop/build/entitlements.mac.plist"));
    const fold = path.normalize("NFC").toLowerCase();
    check(parts.length <= 32 && entries.length < maxItems && !names.has(fold) && dirs.has(parts.slice(0, -1).join("/") || "."));
    names.add(fold);
    const target = to && join(to, ...parts);
    if (size === null) {
      check(mode === 0o700);
      if (target) fs.mkdirSync(local(target), 0o700);
      dirs.add(path);
      entries.push({ path, size });
    } else {
      check((bytes += size) <= maxBytes);
      const sha256 = target ? output(target, out => transfer(fd, size, out), mode) : transfer(fd, size);
      check(read(fd, padding(size).length).equals(padding(size)));
      entries.push({ path, size, executable: mode === 0o700, sha256 });
      files++;
    }
  }
}

/** Validate before creating anything. Never merge with an existing project. */
export function expandProject(file, destination) {
  const to = local(destination);
  const before = input(file, (fd, { size }) => {
    unpack(fd, size);
    return fs.fstatSync(fd);
  });
  fs.mkdirSync(to, 0o700);
  const created = fs.lstatSync(to);
  try {
    return input(file, (fd, s) => {
      check(before.dev === s.dev && before.ino === s.ino && before.ctimeMs === s.ctimeMs, "Project archive changed.");
      return unpack(fd, s.size, to);
    });
  } catch (error) {
    const now = fs.lstatSync(local(to));
    if (now.isDirectory() && now.dev === created.dev && now.ino === created.ino) fs.rmSync(to, { recursive: true });
    throw error;
  }
}

// Also runs in the installed dashboard image, with just the backup volume mounted
// read-only and an empty output directory. No socket, credentials or network.
function copyTested(from, to, fs, createHash) {
  const fail = () => { throw Error("Invalid or incomplete Switchyard backup."); };
  const stat = path => fs.lstatSync(path, { throwIfNoEntry: false });
  const file = path => {
    const info = stat(path);
    if (!info?.isFile() || info.nlink !== 1) fail();
    return info;
  };
  const dates = fs.readdirSync(from).filter(name => /^20\d\d-\d\d-\d\dT\d\d-\d\d-\d\dZ$/.test(name)).sort().reverse();
  for (const date of dates) {
    const dir = from + "/" + date, out = to + "/" + date;
    if (!stat(dir)?.isDirectory()) fail();
    const metadata = name => {
      const path = dir + "/" + name;
      if (!stat(path)) return "";
      if (file(path).size > 4194304) fail();
      return fs.readFileSync(path, "utf8");
    };
    const about = metadata("about.tsv"), tested = metadata("tested.tsv"), parts = metadata("parts.tsv");
    const finished = /^finished\t([1-9]\d*)$/m.exec(about);
    const ok = /^ok\t(\d+)\t\d+\t\d+\t\d+\t\t\r?\n?$/.exec(tested);
    if (!finished || !ok || Number(ok[1]) < Number(finished[1]) || !/^missing\t0$/m.test(about)
      || /^only\t[^\r\n]+/m.test(about) || !parts.trim() || /^missing\t/m.test(parts)) continue;
    const sums = metadata("SHA256SUMS"), files = new Map();
    for (const line of sums.trimEnd().split(/\r?\n/)) {
      const match = /^([a-f0-9]{64})  (parts\.tsv|etc-dokploy\.[12]\.tar|(?:databases|volumes|secrets|rebuild)\/[a-zA-Z0-9_. -]{1,255})$/.exec(line);
      if (!match || /[. ]$/.test(match[2]) || files.has(match[2]) || files.size >= 19980) fail();
      files.set(match[2], match[1]);
    }
    if (!files.has("parts.tsv") || files.size < 2) fail();
    fs.mkdirSync(out, 0o700);
    for (const [name, data] of Object.entries({ "about.tsv": about, "tested.tsv": tested, SHA256SUMS: sums })) {
      fs.writeFileSync(out + "/" + name, data, { flag: "wx", mode: 0o600 });
    }
    for (const name of ["apps.tsv", "restore.sh", "README.txt"]) if (stat(dir + "/" + name)) files.set(name, files.get(name));
    const buffer = Buffer.alloc(1024 * 1024);
    let total = 0;
    for (const [name, expected] of files) {
      if (name.includes("/")) {
        const sub = "/" + name.split("/")[0];
        if (!stat(dir + sub)?.isDirectory()) fail();
        if (!stat(out + sub)) fs.mkdirSync(out + sub, 0o700);
      }
      const source = dir + "/" + name, target = out + "/" + name;
      const before = file(source);
      if ((total += before.size) > 16 * 1024 ** 3) fail();
      const fd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const hash = createHash("sha256");
      try {
        const info = fs.fstatSync(fd);
        if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino) fail();
        const dest = fs.openSync(target, "wx", 0o600);
        try {
          for (let left = before.size; left;) {
            const got = fs.readSync(fd, buffer, 0, Math.min(left, buffer.length));
            if (!got) fail();
            hash.update(buffer.subarray(0, got));
            fs.writeFileSync(dest, buffer.subarray(0, got));
            left -= got;
          }
          fs.fsyncSync(dest);
        } finally { fs.closeSync(dest); }
        if (fs.fstatSync(fd).ctimeMs !== before.ctimeMs || (expected && hash.digest("hex") !== expected)) fail();
      } finally { fs.closeSync(fd); }
    }
    if (metadata("parts.tsv") !== parts || metadata("tested.tsv") !== tested || metadata("about.tsv") !== about || metadata("SHA256SUMS") !== sums) fail();
    return date;
  }
  throw Error("No complete tested Switchyard backup.");
}

async function dashboard(out, docker) {
  const usual = "/var/lib/switchyard/backups";
  if (docker === runDocker && process.platform === "linux" && fs.lstatSync(usual, { throwIfNoEntry: false })?.isDirectory()) {
    return copyTested(local(usual), out, fs, createHash);
  }
  const call = async args => (await docker("docker", args, { windowsHide: true, shell: false, encoding: "utf8", timeout: 300_000,
    maxBuffer: 16 * 1024 })).trim();
  check(!/[,"\r\n]/.test(out), "Unsupported dashboard staging path.");
  const image = await call(["container", "inspect", "--format", "{{.Image}}", "switchyard"]);
  check(/^sha256:[a-f0-9]{64}$/.test(image), "Missing Switchyard dashboard.");
  const volume = await call(["volume", "inspect", "--format", "{{.Driver}} {{json .Options}}", "switchyard-backups"]);
  check(/^local (null|\{\})$/.test(volume), "Missing local Switchyard backup volume.");
  const program = "console.log((" + copyTested.toString() + ")('/backups','/out',require('node:fs'),require('node:crypto').createHash))";
  const date = await call(["run", "--rm", "--pull=never", "--network=none", "--read-only", "--no-healthcheck", "--cap-drop=ALL",
    "--security-opt=no-new-privileges", "--mount", "type=volume,source=switchyard-backups,target=/backups,readonly,volume-nocopy",
    "--mount", "type=bind,source=" + out + ",target=/out", "--entrypoint", "node", image, "-e", program]);
  check(/^20\d\d-\d\d-\d\dT\d\d-\d\d-\d\dZ$/.test(date) && fs.lstatSync(join(out, date)).isDirectory());
  return date;
}

const staged = new WeakMap();
export function cleanupSources(results) {
  const stage = staged.get(results);
  if (!stage) return;
  const { root, dir, stat } = stage, now = fs.lstatSync(local(dir));
  check(dirname(dir) === root && /^sources-[a-zA-Z0-9]{6}$/.test(basename(dir)) &&
    now.isDirectory() && now.dev === stat.dev && now.ino === stat.ino, "Staging directory changed.");
  fs.rmSync(dir, { recursive: true });
  staged.delete(results);
}

const inside = (root, path) => (path.toLowerCase() + sep).startsWith(root.toLowerCase() + sep);

const labelOK = value => typeof value === "string" && /^[^\x00-\x1f\x7f/\\]{1,80}$/.test(value) && value.trim();

/** Keep the returned list until cleanupSources(list), including on encryption or transfer failure.
 * Only scheduled jobs tolerate unavailable projects. The picker must validate before saving approval. */
export async function approvedSources({ root, projects = [], includeDashboard = false, tolerant = false }, docker = runDocker) {
  root = local(root);
  check(fs.lstatSync(root).isDirectory() && Array.isArray(projects) && projects.length <= 64, "Invalid host approval list.");
  const results = [], ids = new Set(["dashboard", "workspace"]);
  results.excluded = 0;
  results.sourceErrors = [];
  const dir = fs.mkdtempSync(join(root, "sources-"));
  staged.set(results, { root, dir, stat: fs.lstatSync(dir) });
  const workspace = { id: "workspace", label: "Linked computers workspace", kind: "sqlite", path: join(root, "workspace.db") };
  async function capture(spec) {
    const { id, label, kind } = spec;
    const folder = kind === "folder" || kind === "repository";
    check(typeof id === "string" && /^[a-z0-9_-]{1,64}$/i.test(id) && !unsafe.test(id) && labelOK(label) &&
      (folder || kind === "sqlite" || kind === "file"), "Invalid project approval.");
    const source = local(spec.path);
    if (spec !== workspace) {
      check(!ids.has(id.toLowerCase()), "Duplicate project ID.");
      ids.add(id.toLowerCase());
      check(dirname(source) !== source && !inside(root, source) && !inside(source, root) && !inside(source, homedir()) &&
        !source.split(sep).some(excluded), "Choose a project separate from private or linked computer data.");
    }
    const ext = folder ? ".project.tar" : kind === "sqlite" ? ".sqlite" : /\.[a-z0-9]{1,16}$/i.exec(source)?.[0] || ".file";
    const path = join(dir, id + ext);
    let skipped = 0;
    try {
      if (kind === "sqlite") await sqlite(source, path);
      else if (folder) {
        const repository = kind === "repository" ? await tracked(source) : undefined;
        skipped = output(path, fd => project(source, fd, repository));
      } else {
        check(!database.test(source), "Select SQLite databases separately.");
        input(source, (fd, { size }) => {
          check(size > 0 && size <= maxBytes, "Empty or oversized file.");
          output(path, out => transfer(fd, size, out, true));
        });
      }
      const sha256 = input(path, (fd, { size }) => transfer(fd, size));
      results.push({ id, label, kind: "file", path, sha256 });
      results.excluded += skipped;
    } catch (error) {
      // A large partial archive must not consume space needed by the remaining approvals.
      if (fs.lstatSync(local(path), { throwIfNoEntry: false })?.isFile()) fs.unlinkSync(path);
      throw error;
    }
  }
  try {
    await capture(workspace);
    for (const spec of projects) {
      try { await capture(spec); }
      catch (error) {
        if (tolerant !== true) throw error;
        const label = labelOK(spec?.label) ? spec.label : "An approved project";
        results.sourceErrors.push(label + " could not be backed up.");
      }
    }
    if (includeDashboard === true) {
      const out = join(dir, "dashboard");
      fs.mkdirSync(out, 0o700);
      try {
        const date = await dashboard(out, docker);
        results.push({ id: "dashboard", label: "Switchyard tested backup", kind: "snapshot", path: join(out, date) });
      } catch {
        results.warnings = ["Dashboard backup unavailable or failed verification. Check the local Switchyard backup and its latest restore test."];
      }
    }
    return results;
  } catch (error) {
    cleanupSources(results);
    throw error;
  }
}
