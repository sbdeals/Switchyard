import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { createWeb } from "./web-trio.mjs";
import { runArgs } from "./postgrest-provision.mjs";

const runId = "4f309cbac0de";
const example = { id: "10000000-1111-4222-8333-111111111111", note: "trial snowman ☃" };
const image = runArgs({ name: "dummy", port: 3000, uri: "/dummy" }, "owner", 501).at(-1);

async function fixture(t) {
  // All HTTP goes to a fresh ephemeral loopback listener. No Docker engine,
  // default trial ports, filesystem credentials or real SSH sessions.
  const actions = [], secrets = [], calls = [], web = new Map();
  const pg = { auth: "7".repeat(64), name: host => "db-" + host, network: host => "net-" + host };
  const tags = { "dev.switchyard.trial": "syha", "dev.switchyard.pg-trio": runId };
  const state = { status: 201, rows: [example], stopWorks: true, removeWorks: true };
  const server = http.createServer(async (req, res) => {
    let data = "";
    req.setEncoding("utf8");
    for await (const chunk of req) data += chunk;
    calls.push({ method: req.method, url: req.url, data, headers: req.headers });
    if (req.method === "POST") {
      if (state.status === "lost") return req.socket.destroy();
      return res.writeHead(state.status, { location: "/untrusted" }).end("private response");
    }
    res.end(JSON.stringify(req.url === "/entries?limit=0" ? [] : state.rows));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const request = http.request;
  const ports = [];
  t.mock.method(http, "request", options => {
    assert.equal(options.hostname, "127.0.0.1");
    assert.equal(options.agent, false);
    assert.ok(options.signal instanceof AbortSignal);
    ports.push(options.port);
    return request({ ...options, port: server.address().port });
  });
  const io = {
    secret(host, id, uri) {
      secrets.push({ host, id, uri });
      return host === "mac" ? "/tmp/private files/trio-uri" : "C:\\Private Files\\trio-uri";
    },
    docker(host, args, input = "") {
      actions.push({ host, args, input });
      const [kind, command] = args;
      const value = flag => args[args.indexOf(flag) + 1];
      const selected = flag => args.flatMap((arg, i) => arg === flag ? [args[i + 1]] : []);
      const current = web.get(host);
      if (kind === "run") {
        assert.ok(!current);
        const labels = Object.fromEntries(selected("--label").map(item => item.split("=")));
        const [, ip, port] = /^(127\.0\.0\.1):(\d+):3000$/.exec(value("--publish"));
        const id = (host === "mac" ? "a" : "b").repeat(64);
        web.set(host, {
          Id: id, Name: value("--name"), "Config.Labels": labels, "Config.Image": args.at(-1),
          "HostConfig.RestartPolicy.Name": value("--restart"), "State.Running": true, "State.Status": "running", "State.ExitCode": 0,
          "HostConfig.NetworkMode": value("--network"), "HostConfig.PortBindings": { "3000/tcp": [{ HostIp: ip, HostPort: port }] },
          Mounts: [{ Type: "bind", RW: false, Destination: "/switchyard-uri" }], "Config.Env": selected("--env"),
        });
        return id;
      }
      if (command === "ls") {
        assert.equal(value("--filter"), "name=^/" + api.name(host) + "$");
        return current?.Name ?? "";
      }
      if (command === "inspect") {
        const id = args.at(-1);
        let item;
        if (kind === "network" && id === pg.network(host)) item = { Labels: tags };
        else if (id === pg.name(host)) item = { "Config.Labels": tags, "State.Running": true,
          "NetworkSettings.Networks": { [pg.network(host)]: {} } };
        else {
          assert.ok(current && (current.Name === id || current.Id === id));
          item = current;
        }
        return JSON.stringify(value("--format").slice(1, -1).split(",").map(field => {
          const key = /^\{\{json \.(.+)\}\}$/.exec(field)[1];
          assert.ok(Object.hasOwn(item, key), "unexpected inspection " + key);
          return item[key];
        }));
      }
      assert.equal(kind, "container");
      assert.equal(args.at(-1), current.Id);
      if (command === "kill" && state.stopWorks) Object.assign(current, { "State.Running": false, "State.Status": "exited", "State.ExitCode": 137 });
      else if (command === "start") Object.assign(current, { "State.Running": true, "State.Status": "running", "State.ExitCode": 0 });
      else if (command === "rm" && state.removeWorks) web.delete(host);
      else assert.ok(["rm", "kill"].includes(command));
      return "";
    },
  };
  const api = createWeb(io, runId, pg);
  return { api, pg, io, state, tags, actions, secrets, calls, web, ports };
}

for (const [host, port, uid, arch] of [["windows", 49811, "1000", "amd64"], ["mac", 49812, "501", "arm64"]]) {
  test(host + " uses one isolated pinned web service and idempotent, ownership-checked cleanup", async t => {
    const { api, pg, actions, secrets, ports } = await fixture(t);
    await api.start(host);
    await api.start(host);
    assert.equal(secrets.length, 2);
    assert.deepEqual(secrets[0], { host, id: runId, uri: "postgresql://authenticator:" + pg.auth + "@" + pg.name(host) + ":5432/postgres" });
    const launches = actions.filter(entry => entry.args[0] === "run");
    assert.equal(launches.length, 1);
    const { args } = launches[0];
    const value = flag => args[args.indexOf(flag) + 1];
    assert.equal(value("--publish"), "127.0.0.1:" + port + ":3000");
    assert.equal(value("--network"), pg.network(host));
    assert.equal(value("--user"), uid);
    assert.equal(value("--platform"), "linux/" + arch);
    assert.equal(value("--restart"), "no");
    assert.equal(args.at(-1), image);
    assert.equal(args.filter(arg => arg === "--mount").length, 1);
    assert.match(value("--mount"), /^type=bind,source=.+trio-uri,target=\/switchyard-uri,readonly$/);
    for (const flag of ["--read-only", "--pull=never", "PGRST_DB_ANON_ROLE=web_anon", "PGRST_DB_URI=@/switchyard-uri",
      "PGRST_DB_CONFIG=false", "PGRST_OPENAPI_MODE=disabled"]) assert.ok(args.includes(flag));
    assert.ok(args.includes("PGRST_DB_PRE_REQUEST=public.check_writes"));
    await api.kill(host);
    await api.kill(host);
    await assert.rejects(api.check(host), /stopped/);
    await api.start(host);
    assert.equal(await api.check(host), true);
    await api.remove(host);
    await api.remove(host);
    assert.equal(actions.filter(entry => entry.args[1] === "rm").length, 1);
    assert.equal(actions.filter(entry => entry.args[1] === "kill").length, 1);
    assert.ok(ports.length && ports.every(p => p === port));
    assert.ok(!JSON.stringify(actions).includes(pg.auth));
    assert.ok(!JSON.stringify(actions).includes("postgresql://"));
  });
}

test("the API validates ordered rows and never retries an insert, including a lost acknowledgement", async t => {
  const { api, calls, ports, state } = await fixture(t);
  await api.start("windows");
  assert.deepEqual(await api.list("windows"), [example]);
  assert.equal(calls.at(-1).url, "/entries?select=id,note&order=id.asc");
  state.rows = [example, example];
  await assert.rejects(api.list("windows"), /entry list/);
  assert.equal(await api.insert("windows", { ...example, ignored: "not a column" }), true);
  assert.deepEqual(JSON.parse(calls.at(-1).data), example);
  assert.equal(calls.at(-1).headers.authorization, undefined);
  for (const failure of [200, 307, 409, 503, "lost"]) {
    state.status = failure;
    const before = calls.length;
    await assert.rejects(api.insert("windows", example), /not confirmed/);
    assert.equal(calls.length, before + 1);
    assert.equal(calls.at(-1).method, "POST");
    assert.equal(calls.at(-1).url, "/entries");
  }
  const before = ports.length;
  await assert.rejects(api.insert("windows", { id: "bad", note: "text" }));
  await assert.rejects(api.list("untrusted"));
  assert.equal(ports.length, before);
});

test("foreign owners, wrong restart policies, and failed stops or removals fail closed", async t => {
  const { api, io, pg, state, web, tags, actions, secrets } = await fixture(t);
  assert.throws(() => createWeb(io, "bad", pg));
  tags["dev.switchyard.pg-trio"] = "other";
  await assert.rejects(api.start("mac"), /database/);
  assert.equal(secrets.length, 0);
  tags["dev.switchyard.pg-trio"] = runId;
  await api.start("mac");
  const entry = web.get("mac");
  for (const [key, wrong] of [["Id", "c".repeat(64)], ["Config.Labels", {}], ["HostConfig.RestartPolicy.Name", "always"], ["Config.Image", "different"]]) {
    const good = entry[key];
    entry[key] = wrong;
    await assert.rejects(api.kill("mac"));
    await assert.rejects(api.remove("mac"));
    await assert.rejects(api.start("mac"));
    entry[key] = good;
  }
  assert.ok(!actions.some(({ args }) => ["kill", "rm", "start"].includes(args[1])));
  state.stopWorks = false;
  await assert.rejects(api.kill("mac"), /confirm/);
  state.removeWorks = false;
  await assert.rejects(api.remove("mac"), /confirm/);
});
