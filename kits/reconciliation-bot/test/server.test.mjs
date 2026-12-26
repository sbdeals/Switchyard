import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "../dist/server.js";

// Exercise the same server and static files as the container. Never call a
// developer's configured AI service while exercising the offline path.
delete process.env.SWITCHYARD_AI_BASE_URL;

async function start(t, options = {}) {
  const dataDir = await mkdtemp(join(import.meta.dirname, ".http-"));
  let server;
  async function restart() {
    if (server) await new Promise(resolve => server.close(resolve));
    server = createServer({ dataDir, ...options });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  await restart();

  // Use node:http to control Host and Origin independently, as a reverse proxy can.
  function send(path, input, headers = {}) {
    const port = server.address().port;
    const body = typeof input === "string" || Buffer.isBuffer(input) ? input : JSON.stringify(input);
    const post = body !== undefined;
    const opts = {
      host: "127.0.0.1", port, path, method: post ? "POST" : "GET",
      headers: {
        ...(post && { "Content-Type": "application/json", Origin: `http://127.0.0.1:${port}` }),
        ...headers,
      },
    };
    return new Promise((resolve, reject) => {
      const req = request(opts, res => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
        res.on("error", reject);
      });
      req.on("error", reject);
      req.end(body);
    });
  }
  async function api(path, input, expected = 200) {
    const { status, headers, text } = await send(`/api/${path}`, input);
    assert.equal(status, expected, `${path} returned ${status}: ${text.slice(0, 120)}`);
    assert.match(headers["content-type"], /^application\/json/);
    const json = JSON.parse(text);
    if (expected >= 400) assert.ok(json.error);
    return json;
  }
  return { send, api, restart, dataDir };
}

test("serves the local UI and restricts static requests to public assets", async t => {
  const { send } = await start(t);
  const html = await send("/");
  assert.equal(html.status, 200);
  assert.match(html.text, /Load Sample SMB Month/);
  assert.match(html.headers["content-security-policy"], /'self'/);
  assert.doesNotMatch(html.text, /(?:src|href)="(?:https?:)?\/\//i);
  for (const url of ["/app.js", "/app.css"]) {
    assert.equal((await send(url)).status, 200);
  }
  for (const url of ["/src/server.ts", "/../package.json", "/data/state.json", "/%2e%2e/.env"]) {
    assert.equal((await send(url)).status, 404);
  }
});

const password = "generated-operator-password";
function basic(value) {
  return "Basic " + Buffer.from(`operator:${value}`).toString("base64");
}

test("password mode protects the dashboard, records, actions and downloads, leaving health public", async t => {
  const { send } = await start(t, { password });
  assert.equal((await send("/health")).status, 200);
  for (const path of ["/", "/api/state", "/api/audit.csv", "/api/audit.json", "/api/sample"]) {
    const response = await send(path, path === "/api/sample" ? { revision: 0 } : undefined);
    assert.equal(response.status, 401);
    assert.match(response.headers["www-authenticate"], /^Basic /i);
    assert.ok(!response.text.includes(password));
  }
  assert.equal((await send("/api/state", undefined, { Authorization: basic("wrong") })).status, 401);
  const data = await send("/api/state", undefined, { Authorization: basic(password) });
  assert.equal(data.status, 200);
  assert.match(data.headers["cache-control"], /no-store/);
  assert.ok(!data.text.includes(password));
});

test("a configured HTTPS origin is checked even when authenticated behind a proxy", async t => {
  const publicOrigin = "https://books.example.test";
  const { send } = await start(t, { publicOrigin, password });
  const headers = { Host: "books.example.test", Authorization: basic(password), Origin: publicOrigin };
  for (const invalid of [{ Host: "foreign.test" }, { Origin: "http://books.example.test" }]) {
    const res = await send("/api/sample", { revision: 0 }, { ...headers, ...invalid });
    assert.equal(res.status, 403);
  }
  assert.equal((await send("/api/sample", { revision: 0 }, headers)).status, 200);
});

test("rejects untrusted hosts, cross-origin and malformed requests without changing state", async t => {
  const { send, api } = await start(t);
  const before = await api("state");
  for (const headers of [
    { Host: "foreign.test", Origin: "http://foreign.test" },
    { Origin: "" },
    { Origin: "null" },
    { Origin: "https://foreign.test", "X-Forwarded-Host": "foreign.test" },
    { "Sec-Fetch-Site": "cross-site" },
  ]) {
    const response = await send("/api/sample", { revision: before.revision }, headers);
    assert.equal(response.status, 403);
  }
  const form = await send("/api/sample", { revision: before.revision }, { "Content-Type": "text/plain" });
  assert.equal(form.status, 415);
  await api("sample", "{broken", 400);
  await api("sample", {}, 400);
  assert.deepEqual(await api("state"), before);
});

test("the sample month covers the review queue and offline explanations do not mutate state", async t => {
  const { api } = await start(t);
  const state = await api("sample", { revision: 0 });
  assert.deepEqual(new Set(state.items.map(item => item.kind)),
    new Set(["exact", "fuzzy", "split", "duplicate", "missing-receipt", "unmatched"]));
  assert.ok(state.items.every(item => item.status === "pending"));
  const missing = state.items.find(item => item.kind === "missing-receipt");
  const explanation = await api(`items/${missing.id}/explain`, { revision: state.revision });
  assert.equal(explanation.source, "offline");
  assert.ok(explanation.explanation.length > 0);
  assert.deepEqual(new Set(explanation.journal.map(line => line.side)), new Set(["Debit", "Credit"]));
  assert.deepEqual(await api("state"), state);
});

test("custom deployments fail closed for insecure or ambiguous origins and weak credentials", () => {
  const dataDir = import.meta.dirname;
  for (const publicOrigin of [
    "invalid", "http://books.example.test", "https://user:pass@books.example.test",
    "https://books.example.test/path", "https://books.example.test?query", "https://books.example.test#fragment",
  ]) {
    assert.throws(() => createServer({ dataDir, publicOrigin, password }), /PUBLIC_ORIGIN/);
  }
  assert.throws(() => createServer({ dataDir, publicOrigin: "https://books.example.test" }), /BOT_PASSWORD/);
  assert.throws(() => createServer({ dataDir, password: "too short" }), /BOT_PASSWORD/);
  assert.throws(() => createServer({ dataDir, password: " ".repeat(25) }), /BOT_PASSWORD/);
});

test("shared network binds and both deployment manifests require credentials", async () => {
  const file = name => new URL("../" + name, import.meta.url);
  const startup = spawnSync(process.execPath, [fileURLToPath(file("dist/server.js"))], {
    env: { ...process.env, HOST: "0.0.0.0", BOT_PASSWORD: "", PUBLIC_ORIGIN: "" },
    encoding: "utf8", timeout: 3000,
  });
  assert.equal(startup.status, 1);
  assert.match(startup.stderr, /Set BOT_PASSWORD/);
  for (const name of ["docker-compose.yml", "switchyard.blueprint.yaml"]) {
    const compose = await readFile(file(name), "utf8");
    assert.match(compose, /BOT_PASSWORD: "\$\{BOT_PASSWORD:\?/);
    assert.match(compose, /read_only: true/);
    assert.match(compose, /cap_drop: \[ALL\]/);
    assert.match(compose, /no-new-privileges:true/);
    if (name === "docker-compose.yml") assert.match(compose, /127\.0\.0\.1:8080:8080/);
    else assert.doesNotMatch(compose, /\bports:/);
  }
  const dockerfile = await readFile(file("Dockerfile"), "utf8");
  const runtime = dockerfile.split(/^FROM /m).at(-1);
  assert.match(runtime, /^COPY --from=build \/app\/dist/m);
  assert.match(runtime, /^USER node\s+EXPOSE 8080/m);
  assert.doesNotMatch(runtime, /node_modules|npm ci|USER root/);
});

test("rejects wrong ports and cross-site reads including reports", async t => {
  const { send } = await start(t);
  const link = { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" };
  assert.equal((await send("/", undefined, link)).status, 200);
  assert.equal((await send("/api/state", undefined, link)).status, 403);
  for (const headers of [
    { Host: "localhost:1" }, { Host: "127.0.0.1.foreign.test" },
    { Origin: "https://foreign.test" }, { "Sec-Fetch-Site": "same-site" },
  ]) {
    assert.equal((await send("/api/audit.csv", undefined, headers)).status, 403);
  }
  const html = await send("/");
  assert.match(html.headers["content-security-policy"], /frame-ancestors 'none'/);
  assert.doesNotMatch(html.headers["content-security-policy"], /unsafe/);
  assert.equal(html.headers["x-content-type-options"], "nosniff");
  assert.equal(html.headers["cross-origin-resource-policy"], "same-origin");
});

test("limits fixed and chunked bodies, rejects malformed UTF-8, and hides invalid input", async t => {
  const { send, api } = await start(t);
  const big = JSON.stringify({ revision: 0, note: "a".repeat(17 * 1024) });
  for (const headers of [{}, { "Transfer-Encoding": "chunked" }]) {
    assert.equal((await send("/api/sample", big, headers)).status, 413);
  }
  const invalid = Buffer.concat([Buffer.from('{"revision":0,"bank":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  const bad = await api("import", invalid, 400);
  assert.match(bad.error, /UTF-8/);
  for (const body of [null, [], true, '{"revision":0,"bank":"private-data"', { revision: 0, bank: "private-data" }]) {
    const result = await api("import", body, 400);
    assert.doesNotMatch(result.error, /private-data/);
  }
  assert.equal((await api("state")).revision, 0);
});

test("imports retain original ledger tokens and reject ambiguous envelopes before writing", async t => {
  const { api } = await start(t);
  const source = '[{"id":"TX","date":"2026-01-01","amount":1.25}]';
  const input = { revision: 0, bank: source };
  for (const body of [
    { ...input, bank: JSON.parse(source) }, { ...input, bank: "" },
    '{"revision":1,"revision":0,"bank":"[]"}',
    '{"revision":0,"bank":"[]","ba\\u006ek":"[]"}',
    '{"revision":0,"options":{"toleranceCents":0,"toleranceCents":120}}',
    '{"revision":0,"options":{"toleranceCents":{}}}',
    { ...input, bank: source.replace("1.25", "1.250000000000000001") },
    { ...input, bank: source.replace("1.25", '1.25,"amount":1.26') },
  ]) await api("import", body, 400);
  const error = await api("import", { ...input, invoices: "bad-data" }, 400);
  assert.match(error.error, /^Invoices/);
  assert.equal((await api("state")).revision, 0);
  const result = await api("import", {
    ...input, invoices: "[]", payouts: "[]", options: { toleranceCents: 0, dateWindowDays: 5 },
  });
  assert.equal(result.items[0].bankCents, 125);
});

test("invalid restorations stop startup without leaking source text or silently resetting a ledger", async t => {
  const { api, dataDir } = await start(t);
  const state = await api("sample", { revision: 0 });
  await api(`items/${state.items[0].id}/action`, { revision: 1, action: "approve" });
  const path = join(dataDir, "state.json");
  const saved = JSON.parse(await readFile(path, "utf8"));
  const check = () => assert.throws(() => createServer({ dataDir }), error => {
    assert.match(error.message, /Cannot restore state.json/);
    assert.doesNotMatch(error.message, /sensitive-input/);
    return true;
  });
  for (const mutate of [
    data => data.revision++,
    data => { data.ledger.bank[0].amountCents = 0.1; },
    data => { data.ledger.bank[0].extra = "sensitive-input"; },
    data => { data.history[0].action = "constructor"; },
    data => { data.history[0].action = "reopen"; },
    data => { data.history[0].id = "0".repeat(24); },
    data => { data.history[0].at = "sensitive-input"; },
  ]) {
    const copy = structuredClone(saved);
    mutate(copy);
    const raw = JSON.stringify(copy);
    await writeFile(path, raw);
    check();
    assert.equal(await readFile(path, "utf8"), raw);
  }
  await writeFile(path, '{"sensitive-input"');
  check();
  await truncate(path, 64 * 1024 * 1024 + 1);
  check();
  if (process.platform !== "win32") {
    await rm(path);
    await symlink("nonexistent", path);
    check();
  }
});

test("partial imports preserve omitted rows, reset decisions and reject malformed batches atomically", async t => {
  const { api, restart, dataDir } = await start(t);
  const bank = "id,date,amount,ref\nTX,2026-04-01,5.25,INV-2";
  const invoices = JSON.stringify([{ id: "INV-2", date: "2026-04-02", amountCents: 525 }]);
  const first = await api("import", { revision: 0, bank, invoices });
  assert.equal(first.items[0].kind, "fuzzy");
  const action = `items/${first.items[0].id}/action`;
  const approved = await api(action, { revision: 1, action: "approve", note: "Contact staff@example.com" });
  assert.equal(approved.items[0].status, "approved");
  assert.equal(approved.history[0].note, "Contact [email]");
  for (const input of [
    {}, { options: null }, { options: { dateWindowDays: 91 } }, { options: { toleranceCents: -1 } },
    { options: { unknown: true } }, { bank: "[]", invoices: "broken" }, { history: [] },
  ]) await api("import", { revision: 2, ...input }, 400);
  assert.deepEqual(await api("state"), approved);
  const next = await api("import", { revision: 2, options: { dateWindowDays: 0 } });
  assert.deepEqual(next.counts, { bank: 1, invoices: 1, payouts: 0 });
  assert.deepEqual(next.items.map(item => item.kind), ["unmatched", "unmatched"]);
  assert.ok(next.items.every(item => item.status === "pending"));
  assert.deepEqual(next.history, approved.history);
  assert.equal(next.batch, 2);
  await api(action, { revision: 3, action: "resolve" }, 404);
  const cleared = await api("import", { revision: 3, bank: "[]" });
  assert.deepEqual(cleared.counts, { bank: 0, invoices: 1, payouts: 0 });
  await restart();
  assert.deepEqual(await api("state"), cleared);
  if (process.platform !== "win32") {
    assert.equal((await stat(join(dataDir, "state.json"))).mode & 0o777, 0o600);
  }
});

test("only one concurrent review commits and reopen preserves the full history", async t => {
  const { api, send, restart } = await start(t);
  const state = await api("sample", { revision: 0 });
  const id = state.items[0].id;
  const action = `items/${id}/action`;
  for (const input of [
    { action: "constructor" }, { action: "approve", note: "x".repeat(1001) },
    { action: "resolve", note: {} }, { action: "ignore", batch: 6 },
  ]) await api(action, { revision: 1, ...input }, 400);
  await api(action, { revision: 1, action: "reopen" }, 409);
  const competing = await Promise.all(["resolve", "ignore"].map(value =>
    send("/api/" + action, { revision: 1, action: value })));
  assert.deepEqual(competing.map(result => result.status).sort(), [200, 409]);
  await api(action, { revision: 2, action: "approve" }, 409);
  await api(`items/${id}/explain`, { revision: 1 }, 409);
  const reopened = await api(action, { revision: 2, action: "reopen" });
  assert.equal(reopened.items[0].status, "pending");
  const ignored = await api(action, { revision: 3, action: "ignore" });
  assert.equal(ignored.items[0].status, "ignored");
  assert.deepEqual(ignored.history.map(event => event.revision), [2, 3, 4]);
  await restart();
  assert.deepEqual(await api("state"), ignored);
});

test("failed durable writes never publish a new revision or leave partial snapshots", async t => {
  const { api, dataDir } = await start(t);
  const before = await api("state");
  await mkdir(join(dataDir, "state.json"));
  const failure = await api("sample", { revision: 0 }, 500);
  assert.ok(!failure.error.includes(dataDir));
  assert.deepEqual(await api("state"), before);
  assert.deepEqual(await readdir(dataDir), ["state.json"]);
});

test("audit downloads include reviewed entries and sanitize formula cells and personal details", async t => {
  const { api, send } = await start(t);
  const bank = [{ id: "=1+2", date: "2026-01-01", amount: -25, vendor: "foo@example.com" }];
  const state = await api("import", { revision: 0, bank: JSON.stringify(bank) });
  await api(`items/${state.items[0].id}/action`, { revision: 1, action: "resolve", note: "@SUM(A1) 212-555-5555" });
  const csv = await send("/api/audit.csv");
  const json = await send("/api/audit.json");
  for (const report of [csv, json]) {
    assert.match(report.headers["content-disposition"], /^attachment;/);
    assert.doesNotMatch(report.text, /foo@example|212-555-5555/);
    assert.match(report.text, /resolved/);
  }
  assert.match(csv.headers["content-type"], /^text\/csv/);
  assert.match(csv.text, /"'=1\+2"/);
  assert.match(csv.text, /"'@SUM/);
  assert.equal(JSON.parse(json.text).history[0].action, "resolve");
});
