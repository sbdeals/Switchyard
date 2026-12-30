// Keep one worker and its loopback forwarding alive for one SSH session.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { parsePeerOptions } from "./compute-peer.mjs";

// SSH passes the remote command through a shell. It is entirely constant.
// Stdin carries the worker module once, then blank lines to keep it alive.
// Closing stdin or losing the heartbeat also stops a stranded remote worker.
const BOOT = [
  "import {createInterface} from 'node:readline'",
  "if (Number(process.versions.node.split('.')[0]) < 22) process.exit(1)",
  "const stop = () => process.exit(0)",
  "const timer = setTimeout(stop, 60000)",
  "const input = createInterface({input: process.stdin})",
  "input.on('close', stop)",
  "input.on('line', () => timer.refresh())",
  "input.once('line', line => import('data:text/javascript;base64,' + line).catch(() => process.exit(1)))",
].join(";");

export async function linkComputer([alias, ...args], launch = spawn, show = console.log) {
  if (!alias || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(alias)) throw new Error("Supply a trusted SSH alias");
  const node = args.includes("--homebrew") ? "/opt/homebrew/bin/node" : "node";
  const workerArgs = args.filter((arg) => arg !== "--homebrew");
  const { port } = parsePeerOptions(workerArgs);
  if (port < 49152) throw new Error("Choose a port between 49152 and 65535");
  const source = await readFile(new URL("./compute-peer.mjs", import.meta.url), "utf8");
  const start = `const {code, port} = await startPeer(${JSON.stringify(workerArgs)}); console.log(JSON.stringify({code, port}));`;
  const child = launch("ssh", [
    "-T", "-x", "-o", "ForwardAgent=no", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
    "-o", "UpdateHostKeys=no", "-o", "ExitOnForwardFailure=yes", "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "-o", "ControlPath=none",
    "-L", `127.0.0.1:${port}:127.0.0.1:${port}`, alias, `${node} --input-type=module -e "${BOOT}"`,
  ], { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });

  let ready = false;
  const stop = () => child.kill();
  const deadline = setTimeout(stop, 30_000);
  const heartbeat = setInterval(() => child.stdin.write("\n"), 15_000);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  child.stdin.on("error", stop);
  const output = createInterface({ input: child.stdout });
  output.once("line", (line) => {
    let hello;
    try { hello = JSON.parse(line); } catch { return stop(); }
    if (hello?.port !== port || typeof hello.code !== "string" || !/^[\w-]{32}$/.test(hello.code)) return stop();
    clearTimeout(deadline);
    ready = true;
    show(`${port}.${hello.code}`);
  });
  try {
    child.stdin.write(Buffer.from(`${source}\n${start}\n`).toString("base64") + "\n");
    const [exit] = await once(child, "close");
    if (!ready) throw new Error("Check the trusted SSH alias, available ports, and Node 22+ on the other computer");
    if (exit !== 0 && !child.killed) throw new Error("SSH connection lost. Start a new link to pair again");
  } finally {
    clearTimeout(deadline);
    clearInterval(heartbeat);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    output.close();
  }
}

if (import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  try {
    await linkComputer(process.argv.slice(2));
  } catch (error) {
    console.error(`Unable to link computer: ${error.message}`);
    process.exitCode = 1;
  }
}
