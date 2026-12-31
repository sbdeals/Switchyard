// Per-user companion. No service account, elevated installer, or dependency tree.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { connect, createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const title = "Switchyard - Linked computers";
const label = "com.switchyard.linked-computers";
const scripts = fileURLToPath(new URL("../", import.meta.url));
const windows = process.platform === "win32";
const exists = (file) => lstatSync(file, { throwIfNoEntry: false });
const hash = (data) => createHash("sha256").update(data).digest("hex");
const descriptor = (data, mode = 0o600) => ({ data, mode });
const agent = (root) => join(root, "runtime", "scripts", "cluster", "agent.mjs");
const manifest = (root) => join(root, "companion-install.json");
const sentinel = (root) => join(root, "stop-request");
const pipe = (root) => `\\\\.\\pipe\\switchyard-linked-${hash(root.toLowerCase()).slice(0, 24)}`;
// Windows OpenSSH exits before connecting if its machine config directory is unset.
const allowed = /^(APPDATA|LOCALAPPDATA|USERPROFILE|HOME|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PROGRAMFILES|PROGRAMDATA|PATH|PATHEXT|TEMP|TMP|TMPDIR|LANG|USERNAME|USER|LOGNAME|HOMEDRIVE|HOMEPATH)$/i;
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => allowed.test(k)));

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function folder(dir) {
  if (!exists(dir)) {
    folder(dirname(dir));
    mkdirSync(dir, { mode: 0o700 });
  }
  check(exists(dir).isDirectory(), `Expected a directory without links at ${dir}`);
}

// Never follow links in the installed tree, including redirected subdirectories.
function checkPath(base, target) {
  const parts = relative(base, target).split(sep);
  check(!parts.includes("..") && !isAbsolute(relative(base, target)), "Unexpected installation path");
  let dir = base;
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part);
    if (exists(dir)) check(exists(dir).isDirectory(), `Refusing redirected folder ${dir}`);
  }
}

function atomic(file, data, mode = 0o600) {
  folder(dirname(file));
  const tmp = file + "." + randomUUID();
  writeFileSync(tmp, data, { flag: "wx", mode });
  try { renameSync(tmp, file); } catch (error) { unlinkSync(tmp); throw error; }
}

export function runtimeFiles(root, source = scripts) {
  const files = new Map();
  function add(name) {
    const input = join(source, name);
    check(exists(input)?.isFile(), `Missing or unsafe runtime file ${name}`);
    files.set(join(root, "runtime", "scripts", name), descriptor(readFileSync(input)));
  }
  function walk(dir) {
    check(exists(join(source, dir))?.isDirectory(), "Missing or unsafe cluster source");
    for (const entry of readdirSync(join(source, dir), { withFileTypes: true })) {
      const name = entry.name;
      if (name.startsWith(".") || /^(node_modules|tests?|__tests__)$|\.(test|spec)\./i.test(name)) continue;
      if (entry.isDirectory()) walk(join(dir, name));
      else if (dir !== "cluster" || name.endsWith(".mjs")) add(join(dir, name));
    }
  }
  walk("cluster");
  for (const name of ["compute-peer.mjs", "peer-backup.mjs"]) add(name);
  check(files.has(agent(root)), "Missing scripts/cluster/agent.mjs");
  return files;
}

const xml = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const plist = (body) => `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>${body}</dict></plist>
`;

export function macFiles(root, home = homedir(), node = process.execPath) {
  // Prefer the same Homebrew installation's stable link across patch upgrades.
  for (const candidate of ["/opt/homebrew/bin/node", "/usr/local/bin/node"]) {
    if (exists(candidate) && realpathSync(candidate) === node) { node=candidate; break; }
  }
  const png = readFileSync(new URL("./assets/Switchyard.png", import.meta.url));
  const header = Buffer.alloc(16);
  header.write("icns", 0); header.writeUInt32BE(16 + png.length, 4);
  header.write("ic09", 8); header.writeUInt32BE(8 + png.length, 12);
  const app = join(home, "Applications", title + ".app", "Contents");
  const service = join(home, "Library", "LaunchAgents", label + ".plist");
  const command = (mode) => [
    "/usr/bin/env", "-i", "HOME=" + home, "PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    "TMPDIR=" + (process.env.TMPDIR || "/tmp"), node, agent(root), mode, "--root", root,
  ];
  return new Map([
    [service, descriptor(plist(`
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${command("serve").map(v => "<string>" + xml(v) + "</string>").join("")}</array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>5</integer><key>Umask</key><integer>63</integer>
<key>ProcessType</key><string>Background</string>`))],
    [join(app, "Info.plist"), descriptor(plist(`
<key>CFBundleIdentifier</key><string>${label}.open</string>
<key>CFBundleName</key><string>${title}</string>
<key>CFBundleExecutable</key><string>launch</string>
<key>CFBundleIconFile</key><string>Switchyard.icns</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string><key>LSUIElement</key><true/>`))],
    [join(app, "MacOS", "launch"), descriptor("#!/bin/sh\nexec " + command("open").map(quote).join(" ") + "\n", 0o700)],
    [join(app, "Resources", "Switchyard.icns"), descriptor(Buffer.concat([header, png]))],
  ]);
}

function ps(program, extra = {}) {
  const executable = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return execFileSync(executable, ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command",
    "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); " + program],
  { windowsHide: true, env: { ...env, ...extra }, encoding: "utf8" }).trim();
}

function protect(root) {
  if (!windows) return chmodSync(root, 0o700);
  ps(`
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true,$false)
    $acl.SetOwner($user)
    foreach ($sid in @($user,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
    }
    [IO.Directory]::SetAccessControl($env:SY_ROOT, $acl)
  `, { SY_ROOT: root });
}

// Windows Script Host starts node invisibly, including at login. The command
// comes from installed paths, never browser input. No command shell is used.
export function windowsLauncher(root, node = process.execPath) {
  const q = (s) => {
    check(!/["%\r\n]/.test(s), "Unsupported character in installation path");
    return '"' + s + '"';
  };
  const watch = [node, join(dirname(agent(root)), "install.mjs"), "watch"].map(q).join(" ");
  const open = [node, agent(root), "open", "--root", root].map(q).join(" ");
  const script = `var shell = new ActiveXObject("WScript.Shell");
var vars = shell.Environment("PROCESS");
var omit = [];
for (var it = new Enumerator(vars); !it.atEnd(); it.moveNext()) {
  var name = String(it.item()).split("=")[0];
  if (name && !${allowed}.test(name)) omit.push(name);
}
for (var i = 0; i < omit.length; i++) vars.Remove(omit[i]);
shell.Run(WScript.Arguments(0) === "watch" ? ${JSON.stringify(watch)} : ${JSON.stringify(open)}, 0, false);
`;
  return Buffer.from("\ufeff" + script, "utf16le");
}

export function windowsFiles(root, create) {
  const destinations = JSON.parse(ps(`
    ConvertTo-Json -Compress -InputObject @([Environment]::GetFolderPath('DesktopDirectory'),
      [Environment]::GetFolderPath('Programs'),[Environment]::GetFolderPath('Startup'))
  `));
  const launcher = join(root, "runtime", "launch.js");
  const files = new Map([[launcher, descriptor(windowsLauncher(root))]]);
  for (const [i, dir] of destinations.entries()) {
    check(isAbsolute(dir), "Missing Windows shortcut directory");
    const target = join(dir, title + ".lnk");
    const tmp = join(root, randomUUID() + ".lnk");
    if (create) {
      ps(`
        $shortcut=(New-Object -ComObject WScript.Shell).CreateShortcut($env:SY_FILE)
        $shortcut.TargetPath=Join-Path $env:SystemRoot 'System32\\wscript.exe'
        $shortcut.Arguments=$env:SY_ARGS
        $shortcut.IconLocation=$env:SY_ICON + ',0'
        $shortcut.Description='Switchyard - Linked computers'
        $shortcut.Save()
      `, { SY_FILE: tmp, SY_ICON: join(root, "runtime", "scripts", "cluster", "assets", "Switchyard.ico"), SY_ARGS: `//B //Nologo "${launcher}" ${i === 2 ? "watch" : "open"}` });
    }
    files.set(target, descriptor(create ? readFileSync(tmp) : ""));
    if (create) unlinkSync(tmp);
  }
  return files;
}

// Only replace bytes written by a prior install. An update or uninstall
// never recursively removes a directory and never enumerates user data.
export function plan(root, files, { uninstall = false, stageOnly = false } = {}) {
  const record = manifest(root);
  check(!exists(record) || exists(record).isFile(), "Invalid install record");
  const old = exists(record) ? JSON.parse(readFileSync(record, "utf8")) : { owner: label, files: {} };
  check(old.owner === label && old.files, "Unrecognized install record");
  const runtime = join(root, "runtime") + sep;
  const known = new Map(Object.entries(old.files));
  if (stageOnly) check([...known.keys()].every(file => file.startsWith(runtime)), "Use a staging folder separate from the live install");
  const targets = new Set([...known.keys(), ...files.keys()]);
  const app = join(homedir(), "Applications", title + ".app");
  for (const file of targets) {
    if (file.startsWith(runtime)) checkPath(root, file);
    else if (stageOnly) continue;
    else {
      check(files.has(file), `Launch location changed. Check ${file} before updating.`);
      if (file.startsWith(app + sep)) {
        checkPath(homedir(), file);
        check(!exists(app) || known.has(join(app,"Contents","Info.plist")), `Existing app at ${app}`);
      }
    }
    if (exists(file)) {
      check(exists(file).isFile() && known.has(file) && hash(readFileSync(file)) === known.get(file),
        `Refusing to replace an unmanaged or modified file at ${file}`);
    }
  }
  return () => {
    const directories = new Set();
    for (const file of targets) {
      if (stageOnly && !file.startsWith(runtime)) continue;
      if (uninstall || !files.has(file)) {
        if (exists(file)) unlinkSync(file);
        known.delete(file);
        for (let dir = dirname(file); (dir + sep).startsWith(runtime) || (dir + sep).startsWith(app + sep); dir = dirname(dir)) {
          directories.add(dir);
        }
      } else {
        const { data, mode } = files.get(file);
        atomic(file, data, mode);
        known.set(file, hash(data));
      }
    }
    for (const dir of [...directories].sort((a, b) => b.length - a.length)) {
      if (exists(dir) && !readdirSync(dir).length) rmdirSync(dir);
    }
    if (uninstall) {
      if (exists(record)) unlinkSync(record);
    } else {
      atomic(record, JSON.stringify({ owner: label, files: Object.fromEntries(known) }));
    }
  };
}

// A named pipe is both the singleton lock and the targeted control channel.
// Stop only the child that this watchdog spawned, never a PID from disk.
export async function watch(root, endpoint = pipe(root)) {
  let child, restart, stopping = false;
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.setTimeout(12_000, () => socket.destroy());
    socket.once("data", (message) => {
      if (message.toString() !== "stop") return socket.end("running");
      stopping = true;
      clearTimeout(restart);
      server.close();
      if (!child) return socket.end("stopped");
      const owned = child;
      const kill = setTimeout(() => owned.kill(), 8000);
      owned.once("exit", () => { clearTimeout(kill); socket.end("stopped"); });
      if (!exists(sentinel(root))) writeFileSync(sentinel(root), "stop\n", { flag: "wx", mode: 0o600 });
    });
  });
  server.listen(endpoint);
  try { await once(server, "listening"); } catch (error) {
    if (error.code === "EADDRINUSE") return;
    throw error;
  }
  function run() {
    if (exists(sentinel(root))) unlinkSync(sentinel(root));
    child = spawn(process.execPath, [agent(root), "serve", "--root", root],
      { cwd: root, windowsHide: true, stdio: "ignore", env });
    child.once("exit", () => {
      child = null;
      if (!stopping) restart = setTimeout(run, 3000);
    });
  }
  run();
  return server;
}

export function control(endpoint, command) {
  return new Promise((resolve, reject) => {
    const socket = connect(endpoint);
    socket.setTimeout(11_000, () => socket.destroy(new Error("Companion did not respond")));
    socket.once("connect", () => socket.write(command));
    socket.once("data", (data) => resolve(data.toString()));
    socket.once("error", (error) => ["ENOENT", "ECONNREFUSED"].includes(error.code) ? resolve(null) : reject(error));
    socket.once("end", () => resolve(null));
  });
}

function launchctl(...args) {
  return execFileSync("/bin/launchctl", args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

// bootout can return before launchd releases the label. Do not reinterpret
// a user-domain timing error as a need for elevated privileges.
export async function startMac(domain, plist, invoke = launchctl, sleep = delay) {
  const job = domain + "/" + label;
  for (const ms of [0, 250, 500, 1000, 2000, 4000]) {
    if (ms) await sleep(ms);
    try { invoke("bootstrap",domain,plist); return; }
    catch (error) {
      if (error.status !== 5 || ms === 4000) throw error;
      let current;
      try { current=invoke("print",job); } catch { continue; }
      check(current.split("\n").some(line=>line.trim()==="path = "+plist),"Another launch agent owns this label");
    }
  }
}

const loginRoot = () => join(windows ? process.env.LOCALAPPDATA :
  join(homedir(), "Library", "Application Support"), "Switchyard", "Cluster");

// A click can recover a missed login launch. Never register a staged copy,
// restart a healthy supervisor or replace another app's launch agent.
export async function ensureRunning(root) {
  check((windows || process.platform==="darwin") && root===loginRoot() &&
    fileURLToPath(import.meta.url)===join(dirname(agent(root)),"install.mjs") &&
    exists(manifest(root))?.isFile(), "Open the installed companion");
  const record=JSON.parse(readFileSync(manifest(root),"utf8"));
  const plist=join(homedir(),"Library","LaunchAgents",label+".plist");
  const launcher=windows ? join(root,"runtime","launch.js") : plist;
  check(record.owner===label && exists(launcher)?.isFile() &&
    record.files?.[launcher]===hash(readFileSync(launcher)), "Invalid login launcher");
  for (const [name,{data}] of runtimeFiles(root)) {
    check(record.files[name]===hash(data),"The installed companion has changed");
  }
  if (windows) {
    if (await control(pipe(root),"status")==="running") return;
  } else {
    let current;
    try { current=launchctl("print","gui/"+process.getuid()+"/"+label); }
    catch (error) { if (error.status!==113 && error.status!==3) throw error; }
    if (current) {
      check(current.split("\n").some(line=>line.trim()==="path = "+plist),"Another launch agent owns this label");
      return;
    }
  }
  await service(root,true);
}

async function startAndWait(root) {
  await service(root,true);
  await (await import("./agent.mjs")).waitForInterface(root);
}

async function service(root, start) {
  if (windows) {
    if (!start) return control(pipe(root), "stop");
    const child = spawn(process.execPath, [join(dirname(agent(root)), "install.mjs"), "watch"],
      { cwd: root, detached: true, windowsHide: true, stdio: "ignore", env });
    child.unref();
    for (let i = 0; i < 50; i++) {
      await delay(100);
      if (await control(pipe(root), "status") === "running") return;
    }
    throw new Error("Windows companion did not start");
  }
  const domain = "gui/" + process.getuid();
  const job = domain + "/" + label;
  const plist = join(homedir(), "Library", "LaunchAgents", label + ".plist");
  if (start) {
      return startMac(domain,plist);
  }
  let current;
  try { current = launchctl("print", job); } catch { return; }
  check(current.split("\n").some(line => line.trim() === "path = " + plist), "Another launch agent owns this label");
  launchctl("bootout", job);
  for (let i=0;i<40;i++) {
    await delay(150);
    try { launchctl("print",job); } catch { return; }
  }
  throw new Error("The Mac companion is still stopping. Try again when it has exited.");
}

export async function main(args) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    root: { type: "string" }, "connect-to": {type:"string"}, name:{type:"string"}, slots:{type:"string"},
  } });
  const [action] = positionals;
  const setup = ["connect-to","name","slots"].some(key=>values[key]!==undefined);
  check(!setup || action==="install","Device options are for the first installation only");
  if (values["connect-to"]!==undefined) check(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(values["connect-to"]),"Choose an existing OpenSSH alias");
  if (values.name!==undefined) check(values.name.trim().length && values.name.length<=64 && !/[\p{Cc}\p{Cf}]/u.test(values.name),"Invalid computer name");
  if (values.slots!==undefined) check(/^(?:[1-9]|1[0-6])$/.test(values.slots),"Choose 1 to 16 job slots");
  const stageOnly = action === "stage";
  check(positionals.length === 1 && ["install", "restart", "stop", "uninstall", "stage", "watch"].includes(action),
    "Use install, restart, stop, uninstall or stage --root <absolute folder>");
  check(stageOnly ? values.root && isAbsolute(values.root) : !values.root, "Only stage accepts an absolute --root");
  check(stageOnly || windows || process.platform === "darwin", "Login installation requires macOS or Windows");
  const root = stageOnly ? resolve(values.root) : loginRoot();
  check(root !== dirname(root), "Choose a private folder");
  if (action === "watch") {
    check(windows && exists(manifest(root))?.isFile(), "Missing Windows companion");
    return watch(root);
  }
  if (!stageOnly && action !== "install") check(exists(manifest(root))?.isFile(), "Companion is not installed");
  folder(root);
  if (stageOnly) check(exists(manifest(root))?.isFile() || !readdirSync(root).length, "Stage into an empty or previously staged folder");
  if (action === "stop" || action === "restart") {
    await service(root, false);
    if (action === "restart") await startAndWait(root);
    console.log(JSON.stringify({ action, root }));
    return;
  }
  const launchers = stageOnly ? new Map() : windows ? windowsFiles(root, action === "install") : macFiles(root);
  const runtime = stageOnly || action === "install" ? runtimeFiles(root) : new Map();
  const apply = plan(root, new Map([...runtime, ...launchers]), { stageOnly, uninstall: action === "uninstall" });
  if (stageOnly || action === "install") protect(root);
  if (setup) {
    const file=join(root,"device.json");
    check(!exists(file) && !exists(join(root,"pair.json")),"Use install without device options to preserve the existing computer");
    writeFileSync(file, JSON.stringify({name:values.name?.trim(),slots:values.slots?Number(values.slots):undefined,
      connectTo:values["connect-to"]}), {mode:0o600,flag:"wx",flush:true});
  }
  if (!stageOnly) await service(root, false);
  if (stageOnly || action === "install" || action === "uninstall") apply();
  if (action === "install") await startAndWait(root);
  console.log(JSON.stringify({ action, root }));
}

if (import.meta.main) {
  try { await main(process.argv.slice(2)); } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
