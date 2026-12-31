// Controller-side helper for a disposable run. The caller owns the pinned
// SSH forward to the Mac and the lifetime of the two private URI files.
import http from "node:http";
import { posix, win32 } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const image = "postgrest/postgrest@sha256:54000f24847d01a2c2302e0041cf0618b875c57fb48507d743cfa9aaa50bf43c";
const hosts = {
  windows: { port: 49811, user: "1000", platform: "linux/amd64", path: win32 },
  mac: { port: 49812, user: "501", platform: "linux/arm64", path: posix },
};
const settings = [
  "PGRST_DB_URI=@/switchyard-uri", "PGRST_DB_ANON_ROLE=web_anon", "PGRST_DB_SCHEMAS=public",
  "PGRST_DB_PRE_REQUEST=public.check_writes",
  "PGRST_DB_CHANNEL_ENABLED=false", "PGRST_DB_CONFIG=false", "PGRST_OPENAPI_MODE=disabled",
  "PGRST_DB_POOL=4", "PGRST_LOG_LEVEL=error",
];
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const validRow = row => typeof row?.id === "string" && uuid.test(row.id) && typeof row.note === "string";
function check(ok, message) {
  if (!ok) throw new Error(message);
}

// No redirects, HTTP proxy, credentials or automatic retries. In particular,
// an interrupted INSERT may have committed, even when no response arrived.
async function call(port, path, data) {
  const write = data !== undefined;
  const request = http.request({
    hostname: "127.0.0.1", port, path, agent: false, signal: AbortSignal.timeout(write ? 15000 : 3000),
    method: write ? "POST" : "GET",
    headers: write ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {},
  });
  try {
    const response = await new Promise((resolve, reject) => {
      request.once("response", resolve).once("error", reject).end(data);
    });
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      check((size += chunk.length) <= 2 * 1024 * 1024, "Oversized reply.");
      chunks.push(chunk);
    }
    check(response.complete && response.statusCode === (write ? 201 : 200), "Unexpected response.");
    return write ? true : JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error(write ? "Entry creation was not confirmed. No retry was sent." : "Trial API read failed.");
  } finally { request.destroy(); }
}

export function createWeb(io, runId, pg) {
  check(typeof runId === "string" && /^[a-f0-9]{12}$/.test(runId), "Invalid trial identifier.");
  check(typeof pg.auth === "string" && /^[a-f0-9]{64}$/.test(pg.auth), "Invalid trial credential.");
  const ids = new Map();
  function target(host) {
    check(Object.hasOwn(hosts, host), "Unknown trial host.");
    return hosts[host];
  }
  const name = host => { target(host); return "sytrio-" + runId + "-web-" + host; };
  const port = host => target(host).port;
  const container = host => {
    const value = io.docker(host, ["container", "ls", "-a", "--filter", "name=^/" + name(host) + "$", "--format", "{{.Names}}"]);
    check(value === "" || value === name(host), "Unexpected trial container lookup.");
    return value;
  };
  function inspect(host, resource, identifier, fields) {
    const format = "[" + fields.map(field => "{{json ." + field + "}}").join(",") + "]";
    const raw = io.docker(host, [resource, "inspect", "--format", format, identifier]);
    try {
      const result = JSON.parse(raw);
      check(Array.isArray(result) && result.length === fields.length);
      return result;
    } catch { throw new Error("Invalid trial inspection result."); }
  }
  function owned(host) {
    const [id, labels, pinned, restart, running, status, exit] = inspect(host, "container", name(host),
      ["Id", "Config.Labels", "Config.Image", "HostConfig.RestartPolicy.Name", "State.Running", "State.Status", "State.ExitCode"]);
    check(/^[a-f0-9]{64}$/.test(id) && (!ids.has(host) || ids.get(host) === id) && labels?.["dev.switchyard.trio"] === runId &&
      labels["dev.switchyard.role"] === "web" && pinned === image && restart === "no" &&
      typeof running === "boolean" && status !== "restarting", "Unowned or unexpected trial web container.");
    ids.set(host, id);
    return { id, running, status, exit };
  }
  function verify(host) {
    const state = owned(host);
    const [network, ports, mounts, env] = inspect(host, "container", state.id,
      ["HostConfig.NetworkMode", "HostConfig.PortBindings", "Mounts", "Config.Env"]);
    const binding = ports?.["3000/tcp"];
    check(network === pg.network(host) && binding?.length === 1 && Object.keys(ports).length === 1 &&
      binding[0].HostIp === "127.0.0.1" && binding[0].HostPort === String(port(host)) &&
      mounts?.length === 1 && mounts[0].Type === "bind" && mounts[0].Destination === "/switchyard-uri" &&
      mounts[0].RW === false && settings.every(setting => env.includes(setting)), "Unexpected trial web configuration.");
    return state;
  }
  function database(host) {
    const db = pg.name(host), network = pg.network(host);
    const valid = value => typeof value === "string" && /^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(value);
    check(valid(db) && valid(network), "Invalid trial database location.");
    const [tags] = inspect(host, "network", network, ["Labels"]);
    const [labels, running, attached] = inspect(host, "container", db, ["Config.Labels", "State.Running", "NetworkSettings.Networks"]);
    check([tags, labels].every(item => item?.["dev.switchyard.trial"] === "syha" &&
      item["dev.switchyard.pg-trio"] === runId) && running && Object.hasOwn(attached, network), "Trial database is not ready.");
    return { db, network };
  }
  async function health(host) {
    const result = await call(port(host), "/entries?limit=0");
    check(Array.isArray(result) && result.length === 0, "Unexpected trial API probe.");
    return true;
  }
  async function start(host) {
    const { user, platform, path } = target(host);
    const { db, network } = database(host);
    const current = container(host) ? verify(host) : null;
    let uri;
    try {
      uri = await io.secret(host, runId, `postgresql://authenticator:${pg.auth}@${db}:5432/postgres`);
    } catch { throw new Error("Could not prepare the private trial connection file."); }
    check(typeof uri === "string" && path.isAbsolute(uri) && !/[,\r\n"\0]/.test(uri) && !uri.includes(pg.auth),
      "Expected an absolute private trial file path.");
    if (!current) {
      io.docker(host, ["run", "--detach", "--platform", platform, "--pull=never", "--name", name(host),
        "--network", network, "--restart", "no", "--publish", "127.0.0.1:" + port(host) + ":3000",
        "--label", "dev.switchyard.trio=" + runId, "--label", "dev.switchyard.role=web",
        "--read-only", "--security-opt", "no-new-privileges", "--cap-drop", "ALL", "--log-driver", "none",
        "--cpus", "1", "--memory", "256m", "--user", user,
        "--mount", "type=bind,source=" + uri + ",target=/switchyard-uri,readonly",
        ...settings.flatMap(setting => ["--env", setting]), image]);
    } else if (!current.running) io.docker(host, ["container", "start", current.id]);
    const state = verify(host);
    check(state.running && (!current || current.id === state.id), "Trial web container did not start.");
    for (let i = 0; i < 30; i++) {
      if (await health(host).catch(() => false)) return true;
      await wait(500);
    }
    throw new Error("Trial web service did not become healthy.");
  }
  async function kill(host) {
    const current = owned(host);
    if (current.running) io.docker(host, ["container", "kill", current.id]);
    const stopped = owned(host);
    check(stopped.id === current.id && !stopped.running && stopped.status === "exited" && stopped.exit === 137,
      "Could not confirm the trial web container stopped.");
  }
  async function remove(host) {
    if (container(host)) {
      const { id } = owned(host);
      io.docker(host, ["container", "rm", "--force", id]);
      check(!container(host), "Could not confirm trial web removal.");
    }
    ids.delete(host);
  }
  async function ready(host) {
    check(verify(host).running, "Trial web container is stopped.");
    return health(host);
  }
  async function list(host) {
    check(owned(host).running, "Trial web container is stopped.");
    const rows = await call(port(host), "/entries?select=id,note&order=id.asc");
    check(Array.isArray(rows) && rows.every((row, index) => validRow(row) &&
      (!index || row.id > rows[index - 1].id)), "Unexpected trial entry list.");
    return rows.map(({ id, note }) => ({ id, note }));
  }
  async function insert(host, row) {
    check(validRow(row), "Expected a UUID and text note.");
    check(owned(host).running, "Trial web container is stopped.");
    return call(port(host), "/entries", JSON.stringify({ id: row.id, note: row.note }));
  }
  return { name, port, start, kill, remove, check: ready, list, insert };
}
