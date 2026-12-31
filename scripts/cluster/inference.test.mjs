import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { bad, makeSecret, problem } from "./core.mjs";
import { createInference } from "./inference.mjs";
import { createLink } from "./link.mjs";
import { createModels } from "./models.mjs";
import { identity, serveRpc } from "./transport.mjs";

const model = "fixture:7b";
const listed = "/v1/models";
const chat = "/v1/chat/completions";
const machine = "x-switchyard-computer";
const usage = { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 };
const input = {
  model, messages: [{ role: "system", content: "Be brief" }, { role: "user", content: "Hello" },
    { role: "assistant", content: "Hi" }, { role: "user", content: [{ type: "text", text: "Again" }] }],
  max_tokens: 123, temperature: 0.1,
};
const post = value => ({ method: "POST", body: JSON.stringify(value) });
let root, keys;
before(async () => {
  root = await mkdtemp(join(tmpdir(), "switchyard-inference-"));
  keys = await Promise.all(["a", "b"].map(name => identity(join(root, name))));
});
after(async () => { if (root) await rm(root, { recursive: true, force: true }); });

// Real paired TLS transport and worker, disposable text-only model fixtures.
async function fixture(t, { preferred = "local", otherModel = model } = {}) {
  async function node(index, name, alias) {
    const device = { id: randomUUID(), name, slots: 1, connectTo: index ? "" : "fixture" };
    const dir = await mkdtemp(join(root, "node-"));
    const host = { device, alias, posts: [], probes: 0, behavior: "ok", listed: alias, online: true };
    host.backend = createServer(async (req, res) => {
      assert.equal(req.headers.authorization, undefined);
      assert.equal(req.headers.cookie, undefined);
      assert.equal(req.headers["x-switchyard-pair"], undefined);
      res.setHeader("content-type", "application/json; charset=utf-8");
      if (req.method === "GET" && req.url === listed) {
        host.probes++;
        return res.end(JSON.stringify({ data: [{ id: host.listed }] }));
      }
      assert.equal(req.url, chat);
      let data = "";
      for await (const piece of req) data += piece;
      host.posts.push(JSON.parse(data));
      host.started?.resolve();
      if (host.behavior === "wait") return;
      if (host.behavior === "error") return res.writeHead(503).end("private error");
      if (host.behavior === "broken") return res.end('{"choices":[{"message":{"content":"partial');
      const message = { role: "assistant", content: name + " answer" };
      if (host.behavior === "tool") message.tool_calls = [{ function: { name: "run" } }];
      res.end(JSON.stringify({ model: host.behavior === "changed" ? "different" : host.alias,
        choices: [{ message, finish_reason: "stop" }], usage, private: "secret" }));
    }).listen(0, "127.0.0.1");
    await once(host.backend, "listening");
    host.rpc = await serveRpc(keys[index], 0, async (req, res, pin) => {
      try {
        if (!host.online) return req.socket.destroy();
        if (req.url.startsWith("/pair/")) return await host.link.handle(req, res, pin, req.url);
        host.link.authorize(pin, req.headers["x-switchyard-pair"]);
        if (host.link.status().paused) throw bad(423, "Sharing paused.");
        await host.models.handle(req, res, req.url);
      } catch (error) { problem(res, error); }
    });
    host.connect = other => {
      host.link = createLink({ root: dir, device, identity: keys[index], forward: other.rpc.address().port,
        connection: { tick() {}, ready: signal=>signal, connected() {}, close() {} } });
    };
    host.enroll = other => {
      host.models = createModels({
        selfId: device.id, peerId: other.device.id, remote: host.link.remoteFor(host.link.current().id),
        local: { model: alias, port: host.backend.address().port, slots: 1 },
      });
    };
    t.after(async () => {
      await host.endpoint?.close();
      host.link?.close();
      await host.models?.close();
      for (const server of [host.rpc, host.backend]) { server.close(); server.closeAllConnections(); }
    });
    return host;
  }
  const a = await node(0, "A", model);
  const b = await node(1, "B", otherModel);
  a.connect(b);
  b.connect(a);
  const pair = async () => {
    await a.link.pair(b.link.begin().code);
    b.link.approve();
    await a.link.tick();
    await b.link.tick();
  };
  await pair();
  a.enroll(b);
  b.enroll(a);
  const token = makeSecret();
  const options = { models: a.models, pair: a.link.current(), link: a.link, model, preferred, port: 0, token };
  const endpoint = a.endpoint = createInference(options);
  const port = await endpoint.ready;
  const call = (path, init = {}) => fetch(`http://127.0.0.1:${port}` + path, {
    ...init, headers: { "content-type": "application/json", authorization: "Bearer " + token, ...init.headers },
  });
  return { a, b, call, options, pair, endpoint };
}

test("the bearer is private, readiness is prompt-free and exact, and the preferred machine recovers", async t => {
  const { a, b, call, options, endpoint } = await fixture(t);
  assert.equal(endpoint.status().enabled, true);
  assert.ok(!JSON.stringify(endpoint.status()).includes(options.token));
  for (const authorization of ["", "Bearer bad", options.token]) assert.equal((await call(listed, { headers: { authorization } })).status, 401);
  assert.equal((await call(chat, { ...post(input), headers: { origin: "null" } })).status, 403);
  assert.equal((await call(chat, { ...post(input), headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await call(chat + "?url=other", post(input))).status, 404);
  assert.equal(a.probes + b.probes, 0);
  const response = await call(listed);
  assert.equal(response.headers.get(machine), "local");
  assert.deepEqual((await response.json()).data.map(m => m.id), [model]);
  a.listed = "different";
  assert.equal((await call(listed)).headers.get(machine), "remote");
  b.listed = "different";
  assert.deepEqual(await (await call(listed)).json(), { object: "list", data: [] });
  assert.equal((await call(chat, post(input))).status, 503);
  assert.equal(a.posts.length + b.posts.length, 0);
  a.listed = model;
  const result = await call(chat, { ...post(input), headers: { cookie: "private" } });
  assert.equal(result.headers.get(machine), "local");
  const completion = await result.json();
  assert.equal(completion.choices[0].message.content, "A answer");
  assert.equal(completion.object, "chat.completion");
  assert.deepEqual(completion.usage, usage);
  assert.deepEqual(a.posts, [{ ...input, stream: false }]);
  assert.ok(!JSON.stringify(completion).includes("secret"));
  const conflict = createInference({ ...options, port: endpoint.status().port });
  await assert.rejects(conflict.ready, { code: "EADDRINUSE" });
  assert.equal(conflict.status().enabled, false);
  await conflict.close();
});

test("remote preference falls back locally before output, then resumes remote without forwarding a partial stream", async t => {
  const { a, b, call } = await fixture(t, { preferred: "remote" });
  b.online = false;
  assert.equal((await call(chat, post(input))).headers.get(machine), "local");
  b.online = true;
  b.behavior = "broken";
  const answer = await call(chat, post({ ...input, stream: true, stream_options: { include_usage: true } }));
  assert.equal(answer.headers.get(machine), "local");
  assert.equal(answer.headers.get("content-type"), "text/event-stream");
  const data = await answer.text();
  assert.doesNotMatch(data, /partial|secret/);
  assert.match(data, /A answer/);
  assert.match(data, /"total_tokens":10/);
  assert.ok(data.endsWith("data: [DONE]\n\n"));
  assert.deepEqual(b.posts, [{ ...input, stream: false }]);
  b.behavior = "ok";
  const fresh = await call(chat, post(input));
  assert.equal(fresh.headers.get(machine), "remote");
  assert.equal((await fresh.json()).choices[0].message.content, "B answer");
  assert.equal(a.posts.length, 2);
});

test("never routes to a different enrolled alias or falls back to an unavailable server", async t => {
  const { a, b, call } = await fixture(t, { otherModel: "other" });
  a.behavior = "error";
  const failed = await call(chat, post(input));
  assert.equal(failed.status, 503);
  assert.doesNotMatch(await failed.text(), /private error/);
  assert.equal(b.posts.length, 0);
  await once(a.backend.close(), "close");
  assert.deepEqual((await (await call(listed)).json()).data, []);
  assert.equal((await call(chat, post(input))).status, 503);
});

test("invalid input and agent tools are blocked on both sides, and attempted tool output is never relayed", async t => {
  const { a, b, call, options } = await fixture(t);
  for (const change of [{ model: "other" }, { token: "short" }, { preferred: "cloud" }, { port: -1 }]) {
    assert.throws(() => createInference({ ...options, ...change }));
  }
  for (const override of [{ model: "other" }, { stream: 1 }, { tools: [] }, { functions: [] }, { url: "http://example.invalid" },
    { messages: [{ role: "tool", content: "x" }] }, { messages: [{ role: "user", content: [{ type: "image_url", image_url: {} }] }] },
    { max_tokens: -1 }, { max_completion_tokens: 10 }, { target: "remote" }, { n: 2 }]) {
    assert.equal((await call(chat, post({ ...input, ...override }))).status, 400);
  }
  const remote = a.link.remoteFor(a.link.current().id);
  assert.equal((await remote("/models/completions", { ...post({ ...input, tools: [] }), headers: { "content-type": "application/json" } })).status, 400);
  assert.equal((await call(chat, post({ ...input, messages: [{ role: "user", content: "z".repeat(270000) }] }))).status, 413);
  assert.equal(a.posts.length + b.posts.length, 0);
  a.behavior = "tool";
  const response = await call(chat, post(input));
  assert.equal(response.headers.get(machine), "remote");
  assert.doesNotMatch(await response.text(), /tool_calls/);
  a.behavior = "changed";
  assert.equal((await call(chat, post(input))).headers.get(machine), "remote");
  b.behavior = "error";
  assert.equal((await call(chat, post(input))).status, 503);
});

test("pause cancels in-flight text without failover and the old key cannot follow a re-pair", async t => {
  const { a, b, call, endpoint, pair } = await fixture(t);
  a.behavior = "wait";
  a.started = Promise.withResolvers();
  const pending = call(chat, post(input));
  await a.started.promise;
  a.link.pause(true);
  endpoint.interrupt();
  assert.equal((await pending).status, 423);
  assert.equal(b.posts.length, 0);
  assert.equal((await call(listed)).status, 423);
  a.link.pause(false);
  b.link.pause(true);
  await a.link.tick();
  assert.equal((await call(chat, post(input))).status, 423);
  b.link.pause(false);
  await a.link.unlink();
  assert.equal((await call(listed)).status, 423);
  await pair();
  assert.equal(endpoint.status().enabled, false);
  assert.equal((await call(chat, post(input))).status, 423);
});
