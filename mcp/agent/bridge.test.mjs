import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const BRIDGE = fileURLToPath(new URL("bridge.mjs", import.meta.url));
const KEY = `swy_${"k".repeat(43)}`;

/** Stands in for Switchyard. `answer` gets the message and the response. */
let answer = () => {};
let seen = [];
const switchyard = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req.setEncoding("utf8")) body += chunk;
  seen.push({ url: `${req.method} ${req.url}`, headers: req.headers, body });
  answer(JSON.parse(body), res);
});
let address = "";
before(async () => { await once(switchyard.listen(0, "127.0.0.1"), "listening"); address = `http://127.0.0.1:${switchyard.address().port}`; });
after(() => switchyard.close());

const json = (res, body, headers = {}, status = 200) => res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
const stream = (res) => res.writeHead(200, { "content-type": "text/event-stream" });

/** Starts the bridge the way an assistant does. */
function start(t, env = {}) {
  seen = [];
  const program = spawn(process.execPath, [BRIDGE], { env: { SWITCHYARD_URL: address, SWITCHYARD_KEY: KEY, ...env } });
  t.after(() => program.kill());
  const out = { text: "", problems: "" };
  program.stdout.setEncoding("utf8").on("data", (text) => { out.text += text; });
  program.stderr.setEncoding("utf8").on("data", (text) => { out.problems += text; });
  const ended = once(program, "close").then(() => { throw new Error(`The bridge ended: ${out.problems}`); });
  ended.catch(() => {});
  let read = 0;
  return {
    program, out,
    say: (...messages) => program.stdin.write(messages.map((message) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`).join("")),
    async next() {
      while (out.text.split("\n").length - 1 <= read) await Promise.race([once(program.stdout, "data"), ended]);
      return JSON.parse(out.text.split("\n")[read++]);
    },
  };
}

test("passes a question on with the key, brings the answer back, and stays the same program for Switchyard", async (t) => {
  const { say, next } = start(t);
  answer = ({ id, method }, res) => json(res, { jsonrpc: "2.0", id, result: { method, protocolVersion: "2025-06-18" } }, { "mcp-session-id": "session-1" });
  say({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
  assert.deepEqual(await next(), { jsonrpc: "2.0", id: 1, result: { method: "initialize", protocolVersion: "2025-06-18" } });
  say({ id: "two", method: "tools/list" });
  assert.equal((await next()).id, "two");
  assert.deepEqual(seen.map(({ headers }) => headers["mcp-protocol-version"]), [undefined, "2025-06-18"]);
  assert.deepEqual(seen.map(({ url, headers }) => [url, headers.authorization, headers["mcp-session-id"]]), [
    ["POST /api/agent/mcp", `Bearer ${KEY}`, undefined],
    ["POST /api/agent/mcp", `Bearer ${KEY}`, "session-1"],
  ]);
  assert.deepEqual(JSON.parse(seen[0].body), { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
});

test("passes on every message of a stream when it comes, however it is cut", async (t) => {
  const { say, next, out } = start(t);
  let finish;
  answer = ({ id }, res) => {
    stream(res).write(': the answer is coming\n\nevent: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"message":"Waiting for your OK"}}\n\n');
    finish = () => {
      const bytes = Buffer.from(`: still working\n\nevent: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: { text: "Tür\u2028auf" } })}\n\n`);
      const middle = bytes.indexOf(0xc3) + 1;
      res.write(bytes.subarray(0, middle));
      setTimeout(() => res.end(bytes.subarray(middle)), 50);
    };
  };
  say({ id: 7, method: "tools/call", params: { name: "delete_app" } });
  assert.equal((await next()).params.message, "Waiting for your OK");
  finish();
  assert.deepEqual(await next(), { jsonrpc: "2.0", id: 7, result: { text: "Tür\u2028auf" } });
  assert.equal(out.text.split("\n").length, 3);
});

test("a text with an unusual line break in it is still one message", async (t) => {
  const { say, next } = start(t);
  answer = ({ id, params }, res) => json(res, { jsonrpc: "2.0", id, result: params });
  say({ id: 1, method: "tools/call", params: { text: "one\u2028two\u2029three" } });
  assert.equal((await next()).result.text, "one\u2028two\u2029three");
});

test("a second question doesn't wait for the first, and one that needs no answer gets none", async (t) => {
  const { say, next } = start(t);
  const open = [];
  answer = ({ id, method }, res) => {
    if (method === "tools/call") open.push([id, stream(res)]);
    else if (method === "notifications/cancelled") res.writeHead(202).end();
    else json(res, { jsonrpc: "2.0", id, result: {} });
  };
  say({ id: 1, method: "tools/call" }, { method: "notifications/cancelled", params: { requestId: 9 } }, { id: 2, method: "ping" });
  assert.equal((await next()).id, 2);
  while (!open.length) await new Promise((resolve) => setTimeout(resolve, 10));
  const [[id, res]] = open;
  res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id, result: {} })}\n\n`);
  assert.equal((await next()).id, 1);
});

test("answers what is still open, then ends with the program that started it", async (t) => {
  const { program, say, next } = start(t);
  answer = ({ id }, res) => setTimeout(() => json(res, { jsonrpc: "2.0", id, result: {} }), 100);
  say({ id: 1, method: "ping" });
  program.stdin.end();
  assert.equal((await next()).id, 1);
  if (program.exitCode === null) await once(program, "exit");
  assert.equal(program.exitCode, 0);
});

const MAKE_ONE = /Settings, Other assistants/;
for (const [when, env, reply, sentence] of [
  ["there is no key", { SWITCHYARD_KEY: "" }, null, MAKE_ONE],
  ["the key was cut off", { SWITCHYARD_KEY: KEY.slice(0, -3) }, null, MAKE_ONE],
  ["the key is mixed with other text", { SWITCHYARD_KEY: KEY + "extra" }, null, MAKE_ONE],
  ["the address is none", { SWITCHYARD_URL: "localhost:3001" }, null, /http:\/\/localhost:3001.*SWITCHYARD_URL/],
  ["a remote address lacks TLS", { SWITCHYARD_URL: "http://example.invalid" }, null, /HTTPS/],
  ["a URL contains credentials", { SWITCHYARD_URL: "https://user:pass@example.invalid" }, null, /SWITCHYARD_URL/],
  ["nothing answers", { SWITCHYARD_URL: "http://127.0.0.1:1" }, null, /doesn't answer at http:\/\/127\.0\.0\.1:1/],
  ["the key was taken back", {}, (res) => json(res, { error: "The owner took this key back." }, {}, 401), /^The owner took this key back\.$/],
  ["something else answers", {}, (res) => res.writeHead(200, { "content-type": "text/html" }).end("<h1>Router</h1>"), /isn't Switchyard/],
  ["another program answers", {}, (res) => json(res, { error: { message: "Not found" } }, {}, 404), /isn't Switchyard/],
  ["it is sent somewhere else", {}, (res) => res.writeHead(307, { location: "http://127.0.0.1:1/elsewhere" }).end(), /redirected/],
  ["an error echoes the key", {}, (res) => json(res, { error: `Bad token ${KEY}` }, {}, 401), /^Bad token \*\*\*$/],
  ["Switchyard stops in the middle", {}, (res) => { stream(res).write(": the answer is coming\n\n"); setTimeout(() => res.destroy(), 50); }, /stopped while this was running/],
  ["the stream ends without an answer", {}, (res) => stream(res).end(": the answer is coming\n\n"), /stopped while this was running/],
]) {
  test(`says what to do when ${when}, and never shows the key`, async (t) => {
    const { say, next, out } = start(t, env);
    answer = (message, res) => reply(res);
    say({ method: "notifications/initialized" }, { id: 3, method: "tools/call" });
    const { id, error } = await next();
    assert.equal(id, 3);
    assert.match(error.message, sentence);
    assert.doesNotMatch(error.message, /[\n!]/);
    assert.doesNotMatch(out.text + out.problems, /swy_/);
    // Nothing is asked twice: it may have been done.
    assert.ok(seen.filter(({ body }) => JSON.parse(body).id === 3).length <= 1);
  });
}
