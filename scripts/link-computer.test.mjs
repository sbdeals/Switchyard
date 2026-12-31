import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import test from "node:test";
import { linkComputer } from "./link-computer.mjs";

test("invalid aliases and settings cannot start SSH", async () => {
  const unexpected = () => assert.fail("unexpected process launch");
  for (const args of [
    [], ["-o"], ["host --other"], ["user@host"], ["host;exit"], ["host", "--port", "22"],
    ["host", "--node", "unknown"], ["host", "--model", "default"], ["host", "--slots", "0"],
  ]) await assert.rejects(linkComputer(args, unexpected), (error) => error.code !== "ERR_ASSERTION");
});

async function unusedPort() {
  for (let i = 0; i < 10; i++) {
    const server = createServer().listen(randomInt(49152, 65536), "127.0.0.1");
    try { await once(server, "listening"); } catch (error) {
      // Windows can reserve an otherwise unused high port for virtualization.
      if (error.code === "EADDRINUSE" || error.code === "EACCES") continue;
      throw error;
    }
    const { port } = server.address();
    server.close();
    await once(server, "close");
    return port;
  }
  throw new Error("No available test port");
}

test("the real stdin program pairs, reports launch settings, and exits on EOF without installing files", { timeout: 10_000 }, async (t) => {
  const model = createServer(socket => socket.end()).listen(0, "127.0.0.1");
  t.after(() => model.close());
  await once(model, "listening");
  const port = await unusedPort();
  const name = "Mac mini's test $(example)";
  const hello = Promise.withResolvers();
  let child;
  const localNode = (exe, args, options) => {
    assert.equal(exe, "ssh");
    for (const flag of ["-T", "StrictHostKeyChecking=yes", "UpdateHostKeys=no", "BatchMode=yes", "ForwardAgent=no", "ExitOnForwardFailure=yes"]) {
      assert.ok(args.includes(flag), flag);
    }
    assert.equal(args.at(-2), "macmini");
    assert.equal(args.at(-3), `127.0.0.1:${port}:127.0.0.1:${port}`);
    assert.equal(args.at(-4), "-L");
    assert.ok(!args.join(" ").includes(name));
    const command = /^\/opt\/homebrew\/bin\/node --input-type=module -e "([^"]+)"$/.exec(args.at(-1));
    assert.ok(command);
    // Exercise the exact remote bootstrap using a local child. Never invoke SSH.
    child = spawn(process.execPath, ["--input-type=module", "-e", command[1]], options);
    t.after(() => child.kill());
    return child;
  };
  const active = linkComputer([
    "macmini", "--homebrew", "--name", name, "--port", String(port), "--slots", "2",
    "--model-port", String(model.address().port), "--model", "default",
  ], localNode, hello.resolve);
  const code = await Promise.race([hello.promise, active]);
  assert.match(code, new RegExp(`^${port}\\.[a-zA-Z0-9_-]{32}$`));
  const base = `http://127.0.0.1:${port}`;
  const paired = await fetch(base + "/pair", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: code.split(".")[1] }),
  });
  const { token } = await paired.json();
  const status = await (await fetch(base + "/status", { headers: { authorization: `Bearer ${token}` } })).json();
  assert.equal(status.name, name);
  assert.equal(status.model, "default");
  assert.equal(status.modelListening, true);
  assert.equal(status.slots, 2);
  child.stdin.end();
  await active;
  assert.equal(child.exitCode, 0);
});

test("unexpected remote output is never printed as a pairing code", async () => {
  const lines = [];
  const instead = (exe, args, options) => {
    assert.match(args.at(-1), /^node --input-type=module /);
    return spawn(process.execPath, ["-e", "console.log('invalid')"], options);
  };
  await assert.rejects(linkComputer(["remote"], instead, (line) => lines.push(line)), /trusted SSH alias/);
  assert.deepEqual(lines, []);
});
