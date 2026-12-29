/**
 * Small stand-ins for Home Assistant, Jellyfin and Paperless, for tests: they
 * answer the calls that the kits make in the way the real ones do, and refuse
 * what the real ones refuse.
 */
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

interface Call { method: string; path: string; query: URLSearchParams; json: Json; form: URLSearchParams; body: Buffer; headers: IncomingMessage["headers"] }
interface Reply { status?: number; body?: Json }

export interface Pretend {
  at: string;
  calls: string[];
  /** The next call whose path has this in it fails once, as if somebody had pulled the plug there. */
  breakAt: string | null;
  stop(): Promise<void>;
}

async function serve(answer: (call: Call) => Reply | null, onSocket?: (request: IncomingMessage, socket: Duplex) => void): Promise<Pretend> {
  const open = new Set<Duplex>();
  const server = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    const body = Buffer.concat(parts);
    const { pathname, searchParams } = new URL(request.url ?? "/", "http://pretend");
    const path = decodeURIComponent(pathname);
    pretend.calls.push(`${request.method} ${path}`);
    const reply = (status: number, value: Json) => { response.writeHead(status, { "content-type": "application/json" }); response.end(typeof value === "string" ? value : JSON.stringify(value ?? null)); };
    if (pretend.breakAt && path.includes(pretend.breakAt)) { pretend.breakAt = null; return reply(500, { message: "the plug was pulled" }); }
    const type = request.headers["content-type"] ?? "";
    const found = answer({
      method: request.method ?? "GET", path, query: searchParams, body, headers: request.headers,
      json: /json/.test(type) && body.length ? JSON.parse(body.toString()) : undefined, form: new URLSearchParams(/urlencoded/.test(type) ? body.toString() : ""),
    });
    reply(found?.status ?? (found ? 200 : 404), found ? found.body : { message: "not found" });
  });
  server.on("connection", (socket) => { open.add(socket); socket.on("close", () => open.delete(socket)); });
  server.on("upgrade", (request, socket) => { if (onSocket) onSocket(request, socket); else socket.destroy(); });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const pretend: Pretend = {
    at: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls: [], breakAt: null,
    stop: () => new Promise((resolve) => { for (const socket of open) socket.destroy(); server.close(() => resolve()); }),
  };
  return pretend;
}

/** The server's side of a WebSocket, one text at a time. */
function websocket(request: IncomingMessage, socket: Duplex, onText: (text: string, send: (value: Json) => void) => void): (value: Json) => void {
  const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const send = (value: Json) => {
    const text = Buffer.from(JSON.stringify(value));
    // In two pieces, as a long answer may come.
    const cut = text.length > 200 ? 150 : text.length;
    const frame = (first: number, part: Buffer) => {
      const head = part.length < 126 ? Buffer.from([first, part.length])
        : part.length < 65_536 ? Buffer.from([first, 126, part.length >> 8, part.length & 255])
          : Buffer.concat([Buffer.from([first, 127]), (() => { const long = Buffer.alloc(8); long.writeBigUInt64BE(BigInt(part.length)); return long; })()]);
      socket.write(Buffer.concat([head, part]));
    };
    frame(cut < text.length ? 0x01 : 0x81, text.subarray(0, cut));
    if (cut < text.length) { frame(0x89, Buffer.from("still here")); frame(0x80, text.subarray(cut)); }
  };
  let rest = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    rest = Buffer.concat([rest, chunk]);
    while (rest.length >= 6) {
      let length = rest[1] & 127;
      let at = 2;
      if (length === 126) { length = rest.readUInt16BE(2); at = 4; } else if (length === 127) { length = Number(rest.readBigUInt64BE(2)); at = 10; }
      if (rest.length < at + 4 + length) return;
      if (!(rest[1] & 128)) throw new Error("A client has to mask what it sends.");
      const mask = rest.subarray(at, at + 4);
      const data = Buffer.from(rest.subarray(at + 4, at + 4 + length)).map((byte, i) => byte ^ mask[i % 4]);
      const kind = rest[0] & 15;
      rest = rest.subarray(at + 4 + length);
      if (kind === 8) { socket.end(Buffer.from([0x88, 0])); return; }
      if (kind === 1) onText(Buffer.from(data).toString(), send);
    }
  });
  socket.on("error", () => {});
  return send;
}

// ---- Home Assistant ------------------------------------------------------------------------------------------------

export interface HaUser { id: string; name: string; username: string | null; password: string | null; group_ids: string[]; is_owner: boolean }
export interface HaDevice { entity_id: string; name: string; room?: string; state: string; exposed?: boolean; attributes?: Json; hidden?: boolean }

export async function pretendHomeAssistant({ devices = [] as HaDevice[] } = {}) {
  const state = {
    open: ["user", "core_config", "analytics", "integration"], users: [] as HaUser[], keys: new Map<string, string>(), named: new Set<string>(), core: {} as Json,
    http: { server_port: 8123, use_x_forwarded_for: false, trusted_proxies: [] as string[], created_at: "2026-12-26" } as Json, pending: null as Json, restarts: 0,
    devices, services: [] as { action: string; data: Json }[],
    /** Does nothing, although it says that it did. */
    stubborn: false,
    /** How often a door is still on its way when somebody looks. */
    moving: 0,
  };
  const codes = new Map<string, string>();
  const give = (userId: string) => { const key = `key-${randomUUID()}`; state.keys.set(key, userId); return key; };
  const who = (key: string | undefined) => state.users.find(({ id }) => id === state.keys.get(key ?? ""));
  const isAdmin = (user: HaUser) => user.is_owner || user.group_ids.includes("system-admin");
  const sockets = new Set<Duplex>();
  const deviceOf = (id: string) => state.devices.find(({ entity_id }) => entity_id === id);
  const asState = (device: HaDevice) => ({ entity_id: device.entity_id, state: device.state, attributes: { friendly_name: device.name, ...device.attributes } });
  const rooms = () => [...new Set(state.devices.flatMap(({ room }) => (room ? [room] : [])))];

  const act = (action: string, data: Json) => {
    state.services.push({ action, data });
    const [kind, what] = action.split("/");
    const most = state.devices.find((device) => device.entity_id === [data.entity_id].flat()[0])?.attributes?.max_temp ?? 35;
    if (action === "climate/set_temperature" && data.temperature > most) return { status: 400, body: { message: `Provided temperature ${data.temperature} is not valid. Accepted range is 7 to ${most}` } };
    for (const id of state.stubborn ? [] : [data.entity_id].flat()) {
      const device = deviceOf(id);
      if (!device || !id.startsWith(`${kind}.`)) continue;
      const set = (more: Json) => { device.attributes = { ...device.attributes, ...more }; };
      if (what === "turn_on" || what === "turn_off") device.state = what === "turn_on" ? "on" : "off";
      if (data.brightness_pct !== undefined) set({ brightness: Math.round(data.brightness_pct * 2.55) });
      if (data.color_temp_kelvin !== undefined) set({ color_temp_kelvin: data.color_temp_kelvin });
      if (data.percentage !== undefined) { set({ percentage: data.percentage }); device.state = data.percentage ? "on" : "off"; }
      if (what === "set_temperature") set(data.temperature === undefined ? { target_temp_low: data.target_temp_low, target_temp_high: data.target_temp_high } : { temperature: data.temperature });
      if (what === "set_cover_position") { set({ current_position: data.position }); device.state = data.position ? "open" : "closed"; }
      if (what === "open_cover" || what === "close_cover") device.state = what === "open_cover" ? "open" : "closed";
      if (what === "lock" || what === "unlock") device.state = `${what}ed`;
    }
    return { body: [] };
  };

  const pretend = await serve(({ method, path, json, form, headers }) => {
    const user = who(headers.authorization?.replace("Bearer ", ""));
    if (path === "/manifest.json") return { body: { name: "Home Assistant", short_name: "Home Assistant" } };
    if (path === "/api/onboarding") return state.open.length ? { body: ["user", "core_config", "analytics", "integration"].map((step) => ({ step, done: !state.open.includes(step) })) } : { status: 404, body: { message: "not found" } };
    const finish = (step: string) => { state.open = state.open.filter((one) => one !== step); };
    if (path === "/api/onboarding/users") {
      if (!state.open.includes("user")) return { status: 403, body: { message: "User step already done" } };
      if (json.username !== json.username.toLowerCase()) return { status: 400, body: { message: "not normalized" } };
      const owner: HaUser = { id: randomUUID(), name: json.name, username: json.username, password: json.password, group_ids: ["system-admin"], is_owner: true };
      state.users.push(owner);
      finish("user");
      const code = randomUUID();
      codes.set(code, owner.id);
      return { body: { auth_code: code } };
    }
    if (path === "/auth/login_flow" && method === "POST") return { body: { flow_id: "flow", type: "form" } };
    if (path === "/auth/login_flow/flow") {
      const found = state.users.find(({ username, password }) => username === json.username && password === json.password);
      if (!found) return { body: { type: "form", errors: { base: "invalid_auth" } } };
      const code = randomUUID();
      codes.set(code, found.id);
      return { body: { type: "create_entry", result: code } };
    }
    if (path === "/auth/token") {
      const userId = codes.get(form.get("code") ?? "");
      return userId ? { body: { access_token: give(userId) } } : { status: 400, body: { error: "invalid_request" } };
    }
    if (!path.startsWith("/api/")) return null;
    if (!user) return { status: 401, body: "401: Unauthorized" };
    if (path.startsWith("/api/onboarding/")) {
      const step = path.split("/").at(-1)!;
      if (!state.open.includes(step)) return { status: 403, body: { message: "step already done" } };
      finish(step);
      return { body: {} };
    }
    if (path === "/api/") return { body: { message: "API running." } };
    if (path === "/api/config") return { body: { location_name: "Lake house", version: "2026.12.3" } };
    if (path === "/api/core/state") return { body: { state: "RUNNING" } };
    if (path.startsWith("/api/services/")) return act(path.slice("/api/services/".length), json);
    if (path.startsWith("/api/states/")) {
      const device = deviceOf(path.slice("/api/states/".length));
      const slow = device && state.moving > 0 && /^(open|closed)$/.test(device.state) && device.entity_id.startsWith("cover.") && (state.moving -= 1, { ...device, state: device.state === "open" ? "opening" : "closing" });
      return device ? { body: asState(slow || device) } : null;
    }
    return null;
  }, (request, socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let user: HaUser | undefined;
    let mine = "";
    const say = websocket(request, socket, (text, send) => {
      const { id, type, ...more } = JSON.parse(text);
      if (type === "auth") {
        user = who(mine = more.access_token);
        return send(user ? { type: "auth_ok" } : { type: "auth_invalid", message: "Invalid access token or password" });
      }
      const ok = (result: Json = null) => send({ id, type: "result", success: true, result });
      const no = (code: string, message: string) => send({ id, type: "result", success: false, error: { code, message } });
      const reads: Record<string, () => Json> = {
        "auth/current_user": () => ({ id: user!.id, name: user!.name, is_admin: isAdmin(user!), is_owner: user!.is_owner }),
        "auth/refresh_tokens": () => [...state.keys].filter(([, id]) => id === user!.id).map(([key]) => ({ id: `refresh-${key}`, is_current: key === mine, type: "long_lived_access_token" })),
        "config/area_registry/list": () => rooms().map((name) => ({ area_id: name.toLowerCase(), name })),
        "config/device_registry/list": () => state.devices.map(({ entity_id, room }) => ({ id: `device-${entity_id}`, area_id: room?.toLowerCase() ?? null })),
        "config/entity_registry/list": () => state.devices.map(({ entity_id, exposed = true, hidden }) => ({ entity_id, device_id: `device-${entity_id}`, area_id: null, hidden_by: hidden ? "user" : null, disabled_by: null, options: { conversation: { should_expose: exposed } } })),
        get_states: () => state.devices.map(asState),
      };
      if (reads[type]) return ok(reads[type]());
      if (type === "auth/long_lived_access_token") {
        const name = `${user!.id} ${more.client_name}`;
        if (state.named.has(name)) return no("unknown_error", "already exists");
        state.named.add(name);
        return ok(give(user!.id));
      }
      // The line belongs to its key, so it ends with it.
      if (type === "auth/delete_refresh_token") { state.keys.delete(more.refresh_token_id.replace(/^refresh-/, "")); return socket.destroy(); }
      if (!isAdmin(user!)) return no("unauthorized", "Unauthorized");
      if (type === "config/core/update") { Object.assign(state.core, more); return ok(); }
      if (type === "config/auth/list") return ok(state.users.map(({ password: _, ...rest }) => rest)); // eslint-disable-line @typescript-eslint/no-unused-vars
      if (type === "config/auth/create") { const made: HaUser = { id: randomUUID(), name: more.name, username: null, password: null, group_ids: more.group_ids, is_owner: false }; state.users.push(made); return ok({ user: made }); }
      if (type === "config/auth/delete") { state.users = state.users.filter((one) => one.id !== more.user_id); return ok(); }
      if (type === "config/auth_provider/homeassistant/create") {
        if (state.users.some(({ username }) => username === more.username)) return no("username_exists", "Username already exists");
        Object.assign(state.users.find((one) => one.id === more.user_id)!, { username: more.username, password: more.password });
        return ok();
      }
      if (type === "http/config") return ok({ stable: state.http, pending: state.pending, active_config_type: state.pending ? "pending" : "stable" });
      if (type === "http/config/configure") {
        if ("created_at" in more.config) return no("invalid_format", "extra keys not allowed");
        state.pending = more.config;
        state.restarts++;
        ok({ restart: true });
        for (const one of sockets) setTimeout(() => one.destroy(), 50);
        return;
      }
      if (type === "http/config/promote") { state.http = { ...state.pending, created_at: "now" }; state.pending = null; return ok(); }
      no("unknown_command", "Unknown command.");
    });
    say({ type: "auth_required", ha_version: "2026.12.3" });
  });
  return Object.assign(pretend, { state, give });
}

// ---- Jellyfin ------------------------------------------------------------------------------------------------------

export interface Film { Id: string; Name: string; ProductionYear?: number; RunTimeTicks?: number; Genres?: string[]; Overview?: string; Type?: string; Path?: string }
interface JfUser { Id: string; Name: string; password: string; Policy: Json; seen: string[] }

export async function pretendJellyfin({ films = [] as Film[] } = {}) {
  const state = {
    owned: false, warm: 0, users: [] as JfUser[], keys: new Map<string, { user: string | null; device: string }>(), libraries: [] as string[], films, info: {} as Json, quick: new Map<string, string | null>(),
    refreshed: 0, screens: [] as Json[], commands: [] as string[],
    /** Screens that say yes and then do nothing. */
    stubborn: false,
    /** So many questions still meet a server that is only starting. */
    away: 0,
  };
  const of = (headers: IncomingMessage["headers"]) => /Token="([^"]+)"/.exec(headers.authorization ?? "")?.[1] ?? "";
  const pretend = await serve(({ method, path, query, json, headers }) => {
    if (state.away) { state.away--; return { status: 503, body: "Jellyfin Server is loading. Please try again shortly." }; }
    const key = state.keys.get(of(headers));
    const user = state.users.find(({ Id }) => Id === key?.user);
    const boss = key && (key.user === null || user?.Policy.IsAdministrator);
    const plain = ({ password: _, seen: __, ...rest }: JfUser) => rest; // eslint-disable-line @typescript-eslint/no-unused-vars
    if (path === "/System/Info/Public") return { body: { ProductName: "Jellyfin Server", ServerName: state.info.ServerName ?? "Attic", Version: "12.4", StartupWizardCompleted: state.owned } };
    if (path.startsWith("/Startup/") || path === "/Library/VirtualFolders") {
      if (state.owned && !boss) return { status: 401, body: "" };
      // The first moments after a start it says that it is healthy and isn't.
      if (path === "/Startup/Configuration" && method === "GET") return state.warm++ < 1 ? { status: 503, body: "" } : { body: {} };
      if (path === "/Startup/Configuration") Object.assign(state.info, json);
      if (path === "/Startup/User" && method === "GET" && !state.users.length) state.users.push({ Id: randomUUID(), Name: "jellyfin", password: "", Policy: { IsAdministrator: true }, seen: [] });
      if (path === "/Startup/User" && method === "POST") {
        if (!state.users.length) return { status: 500, body: "Sequence contains no elements" };
        Object.assign(state.users[0], { Name: json.Name, password: json.Password });
      }
      if (path === "/Library/VirtualFolders" && method === "GET") return { body: state.libraries.map((Name) => ({ Name })) };
      if (path === "/Library/VirtualFolders") state.libraries.push(query.get("name")!);
      if (path === "/Startup/Complete") state.owned = true;
      return { body: null };
    }
    if (path === "/Users/AuthenticateByName") {
      const found = state.users.find(({ Name, password }) => Name === json.Username && password === json.Pw);
      if (!found) return { status: 401, body: "" };
      const device = /DeviceId="([^"]+)"/.exec(headers.authorization ?? "")![1];
      for (const [old, one] of state.keys) if (one.device === device) state.keys.delete(old);
      const token = randomUUID();
      state.keys.set(token, { user: found.Id, device });
      return { body: { AccessToken: token, User: plain(found) } };
    }
    if (!key) return { status: 401, body: "" };
    if (path === "/Users/Me") return user ? { body: plain(user) } : { status: 400, body: "" };
    if (path === "/Sessions/Logout") { state.keys.delete(of(headers)); return { status: 204, body: "" }; }
    if (path === "/Items") return { body: { Items: state.films.map((film) => ({ Type: "Movie", ...film, UserData: { Played: user?.seen.includes(film.Id) ?? false } })) } };
    if (path === "/Shows/NextUp") return { body: { Items: user?.Name === "Family" ? [{ Id: `${query.get("seriesId")}-e2`, Name: "The second one" }] : [] } };
    if (/^\/Shows\/[^/]+\/Episodes$/.test(path)) return { body: { Items: [{ Id: `${path.split("/")[2]}-e1`, Name: "The first one" }] } };
    if (path === "/Sessions") return { body: query.get("controllableByUserId") === user?.Id ? state.screens : [] };
    const screen = state.screens.find(({ Id }) => path.startsWith(`/Sessions/${Id}/`));
    if (screen) {
      const what = path.split("/").at(-1)!;
      state.commands.push(what === "Playing" ? `play ${query.get("itemIds")}` : what);
      if (state.stubborn) return { status: 204, body: "" };
      if (what === "Playing") Object.assign(screen, { NowPlayingItem: { Id: query.get("itemIds"), Name: state.films.find(({ Id }) => Id === query.get("itemIds"))?.Name }, PlayState: { IsPaused: false, PositionTicks: 10_000_000 } });
      if (what === "Pause") screen.PlayState.IsPaused = true;
      if (what === "Unpause") screen.PlayState.IsPaused = false;
      if (what === "Stop") delete screen.NowPlayingItem;
      return { status: 204, body: "" };
    }
    if (!boss) return { status: 403, body: "" };
    if (path === "/Library/Refresh") { state.refreshed++; return { status: 204, body: "" }; }
    if (path === "/QuickConnect/Authorize") {
      if (!state.quick.has(query.get("code")!)) return { status: 404, body: "Unknown secret" };
      state.quick.set(query.get("code")!, query.get("userId"));
      return { body: true };
    }
    if (path === "/Users") return { body: state.users.map(plain) };
    if (path === "/Users/New") {
      if (state.users.some(({ Name }) => Name === json.Name)) return { status: 400, body: "exists" };
      const made: JfUser = { Id: randomUUID(), Name: json.Name, password: json.Password, Policy: { IsAdministrator: false }, seen: [] };
      state.users.push(made);
      return { body: plain(made) };
    }
    const found = state.users.find(({ Id }) => path.startsWith(`/Users/${Id}`));
    if (found && path.endsWith("/Policy")) { found.Policy = json; return { status: 204, body: "" }; }
    if (found && method === "DELETE") { state.users = state.users.filter((one) => one !== found); for (const [old, one] of state.keys) if (one.user === found.Id) state.keys.delete(old); return { status: 204, body: "" }; }
    return null;
  });
  return Object.assign(pretend, { state });
}

// ---- Paperless -----------------------------------------------------------------------------------------------------

export interface Paper { id: number; title: string; content: string; created: string; original_file_name: string; correspondent: number | null; document_type: number | null; tags: number[]; custom_fields: { field: number; value: string | null }[]; archive_serial_number?: number | null }

export async function pretendPaperless({ password = "owner-password", papers = [] as Partial<Paper>[] } = {}) {
  const state = {
    users: [{ id: 1, username: "owner", password }] as Json[], tokens: new Map<string, number>([["token-1", 1]]), warm: 0,
    lists: { custom_fields: [], tags: [], workflows: [], correspondents: [], document_types: [] } as Record<string, Json[]>,
    papers: papers.map((paper, i) => ({ id: i + 1, title: `Paper ${i + 1}`, content: "", created: "2026-12-01", original_file_name: `${i + 1}.pdf`, correspondent: null, document_type: null, tags: [], custom_fields: [], ...paper })) as Paper[],
    tasks: new Map<string, Json>(), searches: [] as string[],
    /** What the next added papers say, and how often one has to ask until they are read. */
    reads: "It says something.", slow: 1,
  };
  const page = (results: Json[]) => ({ body: { count: results.length, results } });
  const pretend = await serve(({ method, path, query, json, form, body, headers }) => {
    if (path === "/api/token/") {
      if (state.warm++ < 1) return { status: 503, body: "" };
      const user = state.users.find((one) => one.username === form.get("username") && one.password === form.get("password"));
      if (!user) return { status: 400, body: { non_field_errors: ["Unable to log in with provided credentials."] } };
      state.tokens.set(`token-${user.id}`, user.id);
      return { body: { token: `token-${user.id}` } };
    }
    const user = state.users.find(({ id }) => id === state.tokens.get(headers.authorization?.replace("Token ", "") ?? ""));
    if (!user) return { status: 401, body: { detail: "Invalid token." } };
    const boss = user.id === 1;
    const [, , kind, id] = path.split("/");
    if (kind === "users") {
      if (!boss) return { status: 403, body: {} };
      if (method === "GET") return page(state.users);
      if (method === "PATCH") { Object.assign(state.users.find((one) => one.id === Number(id)), json); return { body: {} }; }
      const made = { id: state.users.length + 1, ...json };
      state.users.push(made);
      return { status: 201, body: { ...made, password: "****" } };
    }
    if (kind in state.lists) {
      const list = state.lists[kind];
      if (method === "GET") return page(list.filter(({ name }) => !query.has("name__iexact") || name.toLowerCase() === query.get("name__iexact")!.toLowerCase()));
      if (!boss && ["custom_fields", "workflows"].includes(kind)) return { status: 403, body: {} };
      const made = { id: list.length + 1, ...json };
      list.push(made);
      return { status: 201, body: made };
    }
    if (path === "/api/documents/post_document/") {
      const task = randomUUID();
      const name = /filename="([^"]+)"/.exec(body.toString("latin1"))?.[1] ?? "?";
      const mark = createHash("sha256").update(body.subarray(body.indexOf("\r\n\r\n") + 4, body.lastIndexOf("\r\n--"))).digest("hex");
      const made = { id: state.papers.length + 1, title: Buffer.from(name, "latin1").toString().replace(/\.\w+$/, ""), content: state.reads, created: "2026-12-26", original_file_name: name, correspondent: null, document_type: null, tags: [], custom_fields: [], mark };
      const damaged = name.startsWith("damaged");
      // It takes the same file twice.
      if (!damaged) state.papers.push(made);
      state.tasks.set(task, { asked: 0, owner: user.id, task_id: task, input_data: { filename: name }, result_data: damaged ? { error_message: "Not a PDF" } : { document_id: made.id }, final: damaged ? "failure" : "success" });
      return { body: task };
    }
    if (kind === "tasks") {
      if (!boss && !user.user_permissions?.includes("view_paperlesstask")) return { status: 403, body: { detail: "You do not have permission to perform this action." } };
      const task = state.tasks.get(query.get("task_id") ?? "");
      return page(task && (boss || task.owner === user.id) ? [{ ...task, status: task.asked++ < state.slow ? "started" : task.final }] : []);
    }
    if (kind === "documents" && id) {
      const paper = state.papers.find((one) => one.id === Number(id));
      if (!paper) return { status: 404, body: { detail: "Not found." } };
      if (method === "DELETE") return { status: 403, body: {} };
      if (method === "PATCH") Object.assign(paper, json);
      return { body: paper };
    }
    if (kind === "documents") {
      const words = query.get("query");
      if (words !== null) state.searches.push(words);
      const wanted = (words ?? "").toLowerCase().match(/[\p{L}\d][\p{L}\d.,]*/gu)?.filter((word) => word !== "or") ?? [];
      const tag = Number(query.get("tags__id__all") ?? 0);
      const [from, until, mark] = [query.get("created__date__gte") ?? "", query.get("created__date__lte") ?? "9999", query.get("checksum__iexact")];
      const found = state.papers.filter((paper) => (words === null || wanted.some((word) => `${paper.title} ${paper.content}`.toLowerCase().includes(word))) && (!tag || paper.tags.includes(tag))
        && paper.created >= from && paper.created <= until && (!mark || (paper as Json).mark === mark));
      if (query.get("ordering") === "-added") found.reverse();
      return page(found.slice(0, Number(query.get("page_size") ?? 25)).map((paper) => ({ ...paper, __search_hit__: words === null ? undefined : { highlights: `<b>${paper.content.slice(0, 40)}</b> &amp; more` } })));
    }
    return null;
  });
  return Object.assign(pretend, { state });
}
