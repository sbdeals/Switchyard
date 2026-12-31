#!/usr/bin/env node
import { spawn } from "node:child_process";
import { closeSync, createReadStream, realpathSync } from "node:fs";
import { basename } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { openVerifiedArchive, publishedVersions } from "./peer-backup.mjs";

const version = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}\.syp$/;
const smoke = /^sy-smoke-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const storage = ".switchyard-peer-backups";

// Sent as fixed Node source. No user paths, secrets or downloaded scripts.
// Keep this function free of shell expansions and double quotes.
async function receive() {
  const fs = require('node:fs');
  const { createHash, randomUUID } = require('node:crypto');
  const { join } = require('node:path');
  const [folder, name, sha, length] = process.argv.slice(1);
  const dir = join(require('node:os').homedir(), folder);
  const archive = join(dir, name);
  const stat = path => fs.lstatSync(path, { throwIfNoEntry: false });
  if (!stat(dir)) fs.mkdirSync(dir, 0o700);
  const info = stat(dir);
  if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) throw Error();
  async function matches(path) {
    const file = stat(path);
    if (!file) return false;
    if (!file.isFile() || file.nlink !== 1 || file.size !== Number(length)) throw Error();
    const hash = createHash('sha256');
    for await (const data of fs.createReadStream(path)) hash.update(data);
    if (hash.digest('hex') !== sha) throw Error();
    return true;
  }
  if (await matches(archive)) return console.log('skipped ' + sha);
  const temp = join(dir, '.' + randomUUID() + '.partial');
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      let left = Number(length);
      console.log('ready');
      for await (const data of process.stdin) {
        left -= data.length;
        if (left < 0) throw Error();
        fs.writeFileSync(fd, data);
      }
      if (left !== 0) throw Error();
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (!await matches(temp)) throw Error();
    fs.linkSync(temp, archive);
  } finally { fs.unlinkSync(temp); }
  console.log('copied ' + sha);
}

const receiver = receive.toString().replace(/\r?\n\s*/g, " ");
if (/["`$\\%]/.test(receiver)) throw Error("Unsafe remote command.");
const sshOptions = ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oForwardAgent=no",
  "-oForwardX11=no", "-oClearAllForwardings=yes", "-oControlPath=none", "-oConnectTimeout=15",
  "-oServerAliveInterval=15", "-oServerAliveCountMax=3"];

async function transfer(file, options, connect) {
  const name = basename(file);
  if (!version.test(name)) throw Error("Invalid version name.");
  const { fd, size, sha256 } = openVerifiedArchive(file, options["key-file"]);
  let child, upload;
  try {
    const node = options["remote-node"] === "homebrew" ? "/opt/homebrew/bin/node" : "node";
    const command = `${node} -e "(${receiver})().catch(() => process.exit(1))" ${options["remote-dir"]} ${name} ${sha256} ${size}`;
    child = connect("ssh", [...sshOptions, options.peer, command], {
      windowsHide: true, shell: false, stdio: ["pipe", "pipe", "ignore"],
    });
    const success = new Promise(resolve => {
      child.once("error", () => resolve(false));
      child.once("close", code => resolve(code === 0));
    });
    let response = "";
    for await (const chunk of child.stdout) {
      response += chunk;
      if (response.length > 128) throw Error("Invalid peer response.");
      if (!upload && response.startsWith("ready\n")) {
        response = response.slice(6);
        upload = pipeline(createReadStream(null, { fd, start: 0, end: size - 1 }), child.stdin)
          .then(() => true, () => false);
      }
    }
    const status = upload ? "copied" : "skipped";
    if (!await success || (upload && !await upload) || response !== status + " " + sha256 + "\n") {
      throw Error("Missing verified receipt.");
    }
    return { name, sha256, status };
  } finally {
    if (child && child.exitCode === null) child.kill();
    if (upload) await upload;
    else closeSync(fd);
  }
}

export async function copyToPeer(args, connect = spawn) {
  const flags = ["peer", "archive", "versions", "key-file", "remote-dir", "remote-node"];
  const { values, tokens } = parseArgs({ args, tokens: true, options: Object.fromEntries(flags.map(name => [name, { type: "string" }])) });
  if (tokens.length !== Object.keys(values).length || !values.peer || !/^[a-z0-9][a-z0-9_.-]{0,62}$/i.test(values.peer) || !values["key-file"] ||
      Boolean(values.versions) === Boolean(values.archive) ||
      (values["remote-dir"] !== undefined && !smoke.test(values["remote-dir"])) ||
      (values["remote-node"] !== undefined && values["remote-node"] !== "homebrew")) {
    throw Error("Specify a trusted --peer alias, --key-file and exactly one of --archive or --versions.");
  }
  values["remote-dir"] ??= storage;
  const files = values.versions ? publishedVersions(values.versions) : [values.archive];
  const report = { peer: values.peer, remoteDir: values["remote-dir"], copied: 0, skipped: 0, failed: 0, versions: [] };
  for (const file of files) {
    try {
      const receipt = await transfer(file, values, connect);
      report.versions.push(receipt);
      report[receipt.status]++;
    } catch {
      report.failed++;
      report.versions.push({ name: basename(file), status: "failed" });
    }
  }
  return report;
}

if (import.meta.main ?? (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url)) {
  try {
    const report = await copyToPeer(process.argv.slice(2));
    console.log(JSON.stringify(report));
    if (report.failed) process.exitCode = 1;
  } catch {
    console.error("Check peer options, the recovery key and approved archive paths. See docs/peer-backup.md.");
    process.exitCode = 1;
  }
}
