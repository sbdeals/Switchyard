// The Windows controller sends this same probe to the Mac over the drill's
// pinned SSH connection. Keys and completion text stay on the calling host.
async function trial({ host, action, side, stamp }, fixture) {
  const { createHash, X509Certificate } = await import("node:crypto");
  const { join } = await import("node:path");
  const { readFileSync, lstatSync } = await import("node:fs");
  const { homedir } = await import("node:os");
  const { spawnSync } = await import("node:child_process");
  const { request } = await import("node:http");
  const { setTimeout: sleep } = await import("node:timers/promises");
  const windows = host === "windows";
  const model = "switchyard-small", relay = 49632, direct = 19080;
  const digest = data => createHash("sha256").update(data).digest("hex");
  const id = value => typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
  function requireTrial(ok) {
    if (!ok) throw Error("Trial model verification failed.");
  }
  requireTrial((fixture ? fixture.platform : process.platform) === (windows ? "win32" : "darwin"));
  const root = fixture ? fixture.root : join(windows ? process.env.LOCALAPPDATA :
    join(homedir(), "Library", "Application Support"), "Switchyard", "Cluster");
  function read(name) {
    if (fixture) return fixture.read(name);
    requireTrial(lstatSync(name).isFile());
    return readFileSync(name);
  }
  const json = (...parts) => JSON.parse(read(join(root, ...parts)));
  const { pair, paused } = json("pair.json");
  const self = json("device.json").id;
  requireTrial(!paused && id(pair?.epoch) && id(pair.id) && id(pair.device?.id) && id(self) && self !== pair.device.id);
  const config = json("pairs", pair.epoch, "workloads.json");
  const engine = json("model-host.json"), route = config.inference;
  const backend = windows ? /^llama\.cpp-win-x86_64-nvidia-cuda12-avx2-\d+\.\d+\.\d+$/ :
    /^llama\.cpp-mac-arm64-apple-metal-advsimd-\d+\.\d+\.\d+$/;
  requireTrial(config.peer === pair.device.id && config.epoch === pair.epoch &&
    route?.model === model && route.managed === true && route.port === relay && route.preferred === "remote" &&
    typeof route.token === "string" && /^[\w-]{43}$/.test(route.token) &&
    engine.model === model && engine.port === direct && engine.slots === 1 && backend.test(engine.backend) &&
    engine.sha256 === "74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db");
  // A companion stop also suspends its other relays. Require the dedicated
  // two-app trial profile, never a model-only or custom application profile.
  requireTrial(config.apps?.length === 2);
  for (const [i, origin] of ["windows", "mac"].entries()) {
    const app = config.apps[i], local = origin === host;
    requireTrial(app.id === "postgres-" + origin && app.synchronous === true &&
      app.port === 49630 + i && app.backendPort === 49624 + i && app.health === "/entries?limit=0" &&
      app.writerPort === (local ? 49624 : 49626) + i && app.writerHealth === "/rpc/writer_ready" &&
      app.preferred === (local ? "local" : "remote"));
  }
  const installer = join(root, "runtime", "scripts", "cluster", "install.mjs");
  const manifest = json("companion-install.json"), checksum = digest(read(installer));
  requireTrial(manifest.owner === "com.switchyard.linked-computers" && manifest.files?.[installer] === checksum);
  const cert = fixture ? fixture.cert : new X509Certificate(read(join(root, "identity", "cert.pem"))).fingerprint256;
  const peers = [[self, cert], [pair.device.id, pair.pin]];
  if (!windows) peers.reverse();
  const match = digest(JSON.stringify([pair.id, peers]));
  const current = digest(JSON.stringify([match, checksum, engine, config]));
  requireTrial(stamp === current || (!stamp && action === "inspect"));
  if (action === "inspect") return { match, stamp: current };

  // Native loopback HTTP only. Never follow redirects, use an ambient proxy
  // or send a bearer token to the raw llama.cpp endpoint.
  async function http(port, body, headers) {
    const req = request({ hostname: "127.0.0.1", port, agent: false, headers,
      path: body ? "/v1/chat/completions" : "/v1/models", method: body ? "POST" : "GET",
      signal: AbortSignal.timeout(body ? 33000 : 6000) });
    try {
      const res = await new Promise((resolve, reject) => {
        req.once("error", reject).once("response", resolve).end(body);
      });
      let text = "";
      for await (const chunk of res.setEncoding("utf8")) {
        text += chunk;
        requireTrial(text.length <= 65536);
      }
      requireTrial(res.complete && res.statusCode === 200);
      return { side: res.headers["x-switchyard-computer"], body: JSON.parse(text) };
    } finally { req.destroy(); }
  }
  const call = fixture ? fixture.http : http;
  const headers = { authorization: "Bearer " + route.token, "content-type": "application/json" };
  async function until(probe) {
    const deadline = Date.now() + 45000;
    do {
      try { if (await probe()) return; } catch { /* the companion or tunnel can still be starting */ }
      if (fixture) break;
      await sleep(500);
    } while (Date.now() < deadline);
    throw Error("Trial model did not reach the expected state.");
  }
  async function refused(port) {
    try { await call(port); } catch (error) { return error.code === "ECONNREFUSED"; }
    return false;
  }
  if (action === "stop" || action === "restart") {
    const status = fixture ? fixture.control(action) : spawnSync(process.execPath, [installer, action], {
      timeout: 100000, windowsHide: true, stdio: "ignore",
    }).status;
    requireTrial(status === 0);
    if (action === "stop") {
      await until(async () => await refused(relay) && await refused(direct));
      return { stopped: true };
    }
  }
  await until(async () => {
    const raw = await call(direct);
    if (!raw.body.data?.some(item => item.id === model)) return false;
    const result = await call(relay, undefined, headers);
    return result.side === side && result.body.data?.length === 1 && result.body.data[0].id === model;
  });
  if (action !== "chat") return { ready: true };
  // Only readiness is retried. A failed completion is a failed drill.
  const start = performance.now(), issued = Math.floor(Date.now() / 1000);
  const result = await call(relay, JSON.stringify({ model, temperature: 0, max_tokens: 32,
    messages: [{ role: "user", content: "What is the capital of France? Answer in one short sentence." }] }), headers);
  const { body } = result;
  const message = body.choices?.[0]?.message;
  requireTrial(result.side === side && body.model === model && body.object === "chat.completion" &&
    Number.isSafeInteger(body.created) && body.created >= issued && body.created <= Math.floor(Date.now() / 1000) &&
    body.id?.startsWith("chatcmpl-") && id(body.id.slice(9)) && body.choices.length === 1 &&
    message?.role === "assistant" && typeof message.content === "string" && /\bParis\b/i.test(message.content));
  return { side: result.side, completionId: body.id, elapsedMs: Math.round(performance.now() - start) };
}

function other(host) {
  if (host === "windows") return "mac";
  if (host === "mac") return "windows";
  throw Error("Unknown trial model host.");
}

export function createModels(io, fixtures) {
  const seen = new Set();
  let pins, down, changing = false;
  async function run(host, action, side = "remote") {
    other(host);
    const input = { host, action, side, stamp: pins?.[host] };
    try {
      if (fixtures) {
        if (!fixtures[host]) throw Error();
        return await trial(input, fixtures[host]);
      }
      if (host === "windows") return await trial(input);
      const script = "console.log(JSON.stringify(await (" + trial.toString() + ")(" + JSON.stringify(input) + ")))";
      return JSON.parse(io.sshMac("/opt/homebrew/bin/node --input-type=module -", script));
    } catch {
      throw Error("Trial model " + action + " failed on " + host + " (expected " + side + ").");
    }
  }
  async function enroll() {
    const windows = await run("windows", "inspect"), mac = await run("mac", "inspect");
    if (!windows.match || windows.match !== mac.match) throw Error("Trial companions are not paired to each other.");
    pins = { windows: windows.stamp, mac: mac.stamp };
  }
  async function check(survivor, expected = "peer") {
    const peer = other(survivor);
    if (!["local", "peer"].includes(expected)) throw Error("Unknown trial model route.");
    if (!pins) await enroll();
    const side = expected === "peer" ? "remote" : "local";
    const result = await run(survivor, "chat", side);
    const { completionId, elapsedMs } = result;
    if (result.side !== side || !/^chatcmpl-[a-f0-9-]{36}$/.test(completionId) || seen.has(completionId) ||
      !Number.isSafeInteger(elapsedMs) || elapsedMs < 0) throw Error("Missing or repeated trial model response.");
    seen.add(completionId);
    return { survivor, servedBy: side === "remote" ? peer : survivor, side,
      model: "switchyard-small", verified: true, completionId, elapsedMs };
  }
  async function restore(host) {
    const survivor = other(host);
    if (!down) return;
    if (down !== host) throw Error("Only the stopped trial companion can be restarted.");
    if (!(await run(host, "restart")).ready) throw Error("Trial model restart was not confirmed.");
    down = undefined;
    return check(survivor, "peer");
  }
  async function stop(host) {
    const survivor = other(host);
    if (down) throw Error("A trial companion is already stopped.");
    await enroll();
    for (const target of [survivor, host]) {
      if (!(await run(target, "ready")).ready) throw Error("Both model relays must be ready.");
    }
    // The stop may succeed even if SSH loses the reply. Always attempt to
    // recover in that case. The caller also restores in its outage finally.
    down = host;
    try {
      if (!(await run(host, "stop")).stopped) throw Error("Trial model stop was not confirmed.");
    } catch (error) {
      await restore(host);
      throw error;
    }
  }
  async function control(operation, host) {
    if (changing) throw Error("A trial companion change is already in progress.");
    changing = true;
    try { return await operation(host); }
    finally { changing = false; }
  }
  return { check, stop: host => control(stop, host), restore: host => control(restore, host) };
}
