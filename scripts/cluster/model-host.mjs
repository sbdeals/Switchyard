import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { get } from "node:http";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// Pin the exact artifact published by Qwen. Provisioning is separate, and
// session startup never downloads weights or runs a command from the config.
// https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/blob/main/qwen2.5-0.5b-instruct-q4_k_m.gguf
const FILE = "qwen2.5-0.5b-instruct-q4_k_m.gguf";
const SHA = "74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db";
const PORT = 19080, HOST = "127.0.0.1", MODEL = "switchyard-small";
const FAILED = "The local model could not start. Check the installed LM Studio runtime and model file.";

function command(config, platform) {
  const windows = platform === "win32";
  const backend = windows ? /^llama\.cpp-win-x86_64-nvidia-cuda12-avx2-\d+\.\d+\.\d+$/
    : /^llama\.cpp-mac-arm64-apple-metal-advsimd-\d+\.\d+\.\d+$/;
  if ((!windows && platform !== "darwin") || config?.model !== MODEL || config.port !== PORT ||
    config.slots !== 1 || config.sha256 !== SHA || typeof config.backend !== "string" || !backend.test(config.backend)) {
    throw new Error("Invalid local model configuration.");
  }
  const home = homedir();
  const model = join(windows ? process.env.LOCALAPPDATA : join(home, "Library", "Application Support"), "Switchyard", "Cluster", FILE);
  const base = join(home, ".lmstudio", "extensions", "backends");
  const cwd = join(base, config.backend);
  const binary = join(cwd, windows ? "llama-server.exe" : "llama-server");
  // Use an allowlist so the server cannot inherit keys or alternative LLAMA_ARG_* settings.
  const env = windows ? {
    SystemRoot: process.env.SystemRoot, USERPROFILE: home, LOCALAPPDATA: process.env.LOCALAPPDATA,
    PATH: [join(base, "vendor", "win-llama-cuda12-vendor-v2"), join(process.env.SystemRoot, "System32")].join(";"),
  } : { HOME: home, PATH: "/usr/bin:/bin" };
  const args = ["--model", model, "--alias", MODEL, "--host", HOST, "--port", String(PORT),
    "--offline", "--no-webui", "--log-disable", "--device", "none", "--n-gpu-layers", "0",
    "--parallel", "1", "--ctx-size", "4096", "--threads", "2", "--threads-batch", "2", "--cache-ram", "0"];
  return { model, binary, args, options: { cwd, env, windowsHide: true, stdio: "ignore" } };
}

async function verify({ model, binary }, signal) {
  // Existing macOS installs can use "switchyard" on a case-insensitive volume.
  for (const file of [binary, model]) {
    const stat = await lstat(file);
    if (!stat.isFile() || (await realpath(file)).toLowerCase() !== file.toLowerCase()) return false;
    if (file === model && stat.size !== 491400032) return false;
  }
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(model, { signal, highWaterMark: 1024 * 1024 })) hash.update(bytes);
  return hash.digest("hex") === SHA;
}

// A pre-existing server, including one that advertises the expected alias,
// must never be treated as a process that this instance started or can stop.
function available() {
  return new Promise(resolve => {
    const test = createServer(socket => socket.destroy());
    test.once("error", () => resolve(false));
    test.listen({ host: HOST, port: PORT, exclusive: true }, () => test.close(() => resolve(true)));
  });
}

async function ready(signal) {
  try {
    const reply = await new Promise((resolve, reject) => {
      get({ hostname: HOST, port: PORT, path: "/v1/models", agent: false,
        signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]) }, resolve).on("error", reject);
    });
    if (reply.statusCode !== 200) { reply.destroy(); return false; }
    let json = "";
    for await (const chunk of reply.setEncoding("utf8")) {
      json += chunk;
      if (json.length > 65536) return false;
    }
    return JSON.parse(json).data?.some(item => item.id === MODEL) === true;
  } catch { return false; }
}

/** One owned llama-server per active pairing. No daemon, persistent environment changes or automatic downloads. */
export function createModelHost(config, deps = {}) {
  const cmd = command(config, deps.platform ?? process.platform);
  const lifecycle = new AbortController();
  const { signal } = lifecycle;
  let child, exited, checking, closing, retryAt = 0, online = false, problem = "";
  const status = () => ({ model: MODEL, port: PORT, slots: 1, online, running: !!child, problem });
  const force = () => child?.kill("SIGKILL");
  async function stop() {
    online = false;
    if (!child) return;
    child.kill();
    const timer = setTimeout(force, 2500);
    try { await exited; } finally { clearTimeout(timer); }
  }
  function launch() {
    child = (deps.spawn ?? spawn)(cmd.binary, cmd.args, cmd.options);
    process.once("exit", force);
    exited = new Promise(resolve => {
      child.on("error", () => {}); // A failed spawn also emits close. Keep local paths private.
      child.once("close", () => {
        process.removeListener("exit", force);
        child = undefined;
        online = false;
        if (!signal.aborted) {
          problem = FAILED;
          retryAt = Date.now() + 10_000;
        }
        resolve();
      });
    });
  }
  async function check() {
    try {
      if (child) {
        online = await (deps.ready ?? ready)(signal) && !!child && !signal.aborted;
        if (child && !signal.aborted) problem = online ? "" : "The local model is not responding.";
        return;
      }
      if (Date.now() < retryAt) return;
      problem = "";
      if (!await (deps.verify ?? verify)(cmd, signal)) throw new Error();
      if (signal.aborted) return;
      if (!await (deps.available ?? available)()) {
        problem = "Another program is using the local model port.";
        retryAt = Date.now() + 10_000;
        return;
      }
      if (signal.aborted) return;
      launch();
      const until = Date.now() + 30_000;
      while (child && !signal.aborted && Date.now() < until) {
        if (await (deps.ready ?? ready)(signal) && child && !signal.aborted) { online = true; return; }
        await sleep(150, undefined, { signal });
      }
      if (!signal.aborted) await stop();
    } catch {
      if (!signal.aborted) {
        problem = FAILED;
        retryAt = Date.now() + 10_000;
        await stop();
      }
    }
  }
  function tick() {
    if (signal.aborted) return Promise.resolve(status());
    return checking ??= check().then(status).finally(() => { checking = undefined; });
  }
  function close() {
    lifecycle.abort();
    return closing ??= Promise.all([stop(), checking]).then(() => { problem = ""; });
  }
  return { tick, status, close };
}
