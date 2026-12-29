/**
 * Sets up the apps of a kit, from their first start to the point where somebody
 * can use them: first account, library, and a user with few rights for the
 * assistant.
 *
 * Runs in a box of its own, once for each app, because it calls the app by the
 * name of its container: an app gets its address only when it has an owner.
 * A line of JSON comes in, with the passwords to use. Lines of JSON go out:
 * notes on the way, and at the end what the tools need, or a problem in words
 * that can be passed on.
 *
 * Every step looks first whether it was done already, so a second run goes on
 * where the first one was stopped.
 */
import { randomBytes } from "node:crypto";

/** The user the assistant's tools work as. */
const HELPER = { username: "switchyard", name: "Switchyard assistant" };
const PATIENCE_S = 600;

/** A sentence that can be passed on as it is. */
class Problem extends Error {}
const say = (line) => process.stdout.write(`${JSON.stringify(line)}\n`);
const note = (text) => say({ note: text });
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const secret = () => randomBytes(24).toString("base64url");

/** One call. Whoever calls decides about the status. */
async function web(method, url, { headers = {}, json, form, seconds = 60 } = {}) {
  const type = json !== undefined ? "application/json" : form && "application/x-www-form-urlencoded";
  const response = await fetch(url, {
    method, headers: { ...headers, ...(type && { "content-type": type }) }, body: json !== undefined ? JSON.stringify(json) : form && new URLSearchParams(form).toString(),
    redirect: "manual", signal: AbortSignal.timeout(seconds * 1000),
  });
  const text = await response.text();
  try { return { status: response.status, data: JSON.parse(text) }; } catch { return { status: response.status, data: text }; }
}

function must({ status, data }, step) {
  if (status >= 200 && status < 300) return data;
  throw new Error(`${step}: ${status} ${JSON.stringify(data).slice(0, 200)}`);
}

/** Asks again until there is something. */
async function until(step, ask, every = 500) {
  const end = Date.now() + PATIENCE_S * 1000;
  for (;;) {
    let last;
    try {
      const found = await ask();
      if (found) return found;
    } catch (error) {
      if (error instanceof Problem) throw error;
      last = error;
    }
    if (Date.now() > end) throw new Error(`${step}: no answer for ${PATIENCE_S} s${last ? ` (${last.message})` : ""}`);
    await pause(every);
  }
}

const strange = (app) => { throw new Problem(`There is already a ${app} here with an owner of its own, and Switchyard doesn't know the password.`); };

const NOT_TRUSTED = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME/;

/** The first call to an app that somebody else set up, at an address that a person typed. */
async function knock(url) {
  try {
    return await web("GET", url, { seconds: 12 });
  } catch (error) {
    const { code = "" } = error.cause ?? {};
    if (NOT_TRUSTED.test(code)) throw new Problem("Its certificate isn't valid, so the key would not be safe on the way. In your own network, use its http:// address.");
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") throw new Problem("This name isn't known here. Use the address with numbers, such as http://192.168.1.50.");
    throw new Problem("Nothing answers at this address.");
  }
}

// ---- Home Assistant ------------------------------------------------------------------------------------------------

/** Its WebSocket: everything that has no address of its own. */
class Line {
  #last = 0;
  #waiting = new Map();
  #socket;

  static open(at, key) {
    const line = new Line();
    return new Promise((resolve, reject) => {
      const socket = line.#socket = new WebSocket(`${at.replace(/^http/, "ws")}/api/websocket`);
      const timer = setTimeout(() => { socket.close(); reject(new Error("the line did not open")); }, 15_000);
      const settled = (settle, value) => { clearTimeout(timer); settle(value); };
      socket.onerror = () => settled(reject, new Error("the line did not open"));
      socket.onclose = () => { for (const one of line.#waiting.values()) one.reject(new Error("the line was closed")); };
      socket.onmessage = ({ data }) => {
        const said = JSON.parse(data);
        if (said.type === "auth_required") socket.send(JSON.stringify({ type: "auth", access_token: key }));
        else if (said.type === "auth_ok") settled(resolve, line);
        else if (said.type === "auth_invalid") settled(reject, new Error("the line did not accept the key"));
        else if (said.type === "result") {
          const one = line.#waiting.get(said.id);
          line.#waiting.delete(said.id);
          if (said.success) one?.resolve(said.result);
          else one?.reject(new Error(`${one.type}: ${said.error.code} ${said.error.message}`));
        }
      };
    });
  }

  call(type, more = {}) {
    const id = ++this.#last;
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { type, resolve, reject });
      this.#socket.send(JSON.stringify({ id, type, ...more }));
    });
  }

  close() { this.#socket.close(); }
}

const bearer = (key) => ({ headers: { authorization: `Bearer ${key}` } });

function homeAssistant(at) {
  const client_id = `${at}/`;
  const keyFor = async (code) => must(await web("POST", `${at}/auth/token`, { form: { grant_type: "authorization_code", code, client_id } }), "a key for the code").access_token;
  return {
    client_id, keyFor,
    /** A key for half an hour, or null: the password is wrong. */
    async signIn({ username, password }) {
      const { flow_id } = must(await web("POST", `${at}/auth/login_flow`, { json: { client_id, handler: ["homeassistant", null], redirect_uri: client_id } }), "the sign-in form");
      const { type, result } = must(await web("POST", `${at}/auth/login_flow/${flow_id}`, { json: { client_id, username, password } }), "the sign-in");
      return type === "create_entry" ? keyFor(result) : null;
    },
    /** It answers long before it is ready. */
    ready: (key) => until("Home Assistant ready", async () => (await web("GET", `${at}/api/core/state`, { ...bearer(key), seconds: 5 })).data.state === "RUNNING"),
    /** A user that is no administrator, and a key of its own that lasts. `line` has to belong to an administrator. */
    async helper(line) {
      for (const { id, name, username, is_owner } of await line.call("config/auth/list")) {
        if (!is_owner && (username === HELPER.username || name === HELPER.name)) await line.call("config/auth/delete", { user_id: id });
      }
      const { user } = await line.call("config/auth/create", { name: HELPER.name, group_ids: ["system-users"], local_only: false });
      const account = { username: HELPER.username, password: secret() };
      await line.call("config/auth_provider/homeassistant/create", { user_id: user.id, ...account });
      const own = await Line.open(at, await this.signIn(account));
      const key = await own.call("auth/long_lived_access_token", { client_name: HELPER.name, lifespan: 3650 });
      own.close();
      return key;
    },
  };
}

async function lights({ at, owner, key, home, proxies }) {
  const app = homeAssistant(at);
  note("Waiting for its first answer");
  // 404: its wizard is over.
  const steps = await until("Home Assistant's first answer", async () => {
    const { status, data } = await web("GET", `${at}/api/onboarding`, { seconds: 5 });
    return status === 404 ? [] : status === 200 && Array.isArray(data) && data;
  });
  const open = new Set(steps.filter(({ done }) => !done).map(({ step }) => step));

  let boss;
  if (open.has("user")) {
    note("Making your account");
    const { auth_code } = must(await web("POST", `${at}/api/onboarding/users`, { json: { client_id: app.client_id, name: "Owner", ...owner, language: home.language } }), "the first account");
    boss = await app.keyFor(auth_code);
  } else boss = await app.signIn(owner) ?? strange("Home Assistant");

  let line = await Line.open(at, boss);
  if (open.has("core_config")) await line.call("config/core/update", home);
  for (const [step, json] of [["core_config", {}], ["analytics", {}], ["integration", { client_id: app.client_id, redirect_uri: `${app.client_id}?auth_callback=1` }]]) {
    if (open.has(step)) must(await web("POST", `${at}/api/onboarding/${step}`, { ...bearer(boss), json }), step);
  }

  const works = key && (await web("GET", `${at}/api/`, bearer(key))).status === 200;
  if (!works) {
    note("Making a key for the assistant");
    key = await app.helper(line);
  }

  // Until it is told about the router in front of it, it refuses everything that comes from there. What the settings
  // file says about it is only tried out and undone after five minutes. This way it stays.
  await app.ready(boss);
  const now = { ...(await line.call("http/config")).stable };
  for (const about of ["created_at", "error", "error_message"]) delete now[about];
  if (!now.use_x_forwarded_for || !proxies.every((one) => now.trusted_proxies?.includes(one))) {
    note("Getting it ready for its address");
    await line.call("http/config/configure", { config: { ...now, use_x_forwarded_for: true, trusted_proxies: [...new Set([...(now.trusted_proxies ?? []), ...proxies])] } });
    line.close();
    // It restarts by itself, a moment after its answer.
    await pause(1500);
    await app.ready(boss);
    line = await Line.open(at, boss);
    await line.call("http/config/promote");
    if ((await line.call("http/config")).active_config_type !== "stable") throw new Error("the setting for the router did not stay");
  }
  line.close();
  return { key };
}

async function connectLights({ at, key }) {
  // Who it is comes first: nobody else gets to see the key.
  if ((await knock(`${at}/manifest.json`)).data?.name !== "Home Assistant") throw new Problem("Something answers at this address, but it isn't Home Assistant.");
  const { status, data } = await web("GET", `${at}/api/config`, bearer(key));
  if (status !== 200) throw new Problem("This is a Home Assistant, but it doesn't accept the key. Copy the whole key and try again.");
  const line = await Line.open(at, key);
  const { is_admin } = await line.call("auth/current_user");
  const own = is_admin ? await homeAssistant(at).helper(line) : key;
  line.close();
  return { key: own, name: data.location_name, replaced: is_admin };
}

// ---- Jellyfin ------------------------------------------------------------------------------------------------------

/** Every call says who asks. One device for each user: signing in on a device signs everybody else out there. */
const as = (who, key) => ({ headers: { authorization: `MediaBrowser Client="Switchyard", Device="Switchyard ${who}", DeviceId="switchyard-${who}", Version="1"${key ? `, Token="${key}"` : ""}` } });

function jellyfin(at) {
  return {
    /** Its id and a key, or null: the password is wrong. */
    async signIn(who, Username, Pw) {
      const { status, data } = await web("POST", `${at}/Users/AuthenticateByName`, { ...as(who), json: { Username, Pw } });
      return status === 200 ? { id: data.User.Id, key: data.AccessToken } : null;
    },
    async user(boss, Name, Password, more) {
      const user = must(await web("POST", `${at}/Users/New`, { ...as("owner", boss), json: { Name, Password } }), `the user ${Name}`);
      must(await web("POST", `${at}/Users/${user.Id}/Policy`, { ...as("owner", boss), json: { ...user.Policy, ...more } }), `the rights of ${Name}`);
    },
    users: async (boss) => must(await web("GET", `${at}/Users`, as("owner", boss)), "its users"),
    /** `boss`: a key of an administrator. */
    async helper(boss) {
      for (const { Id, Name } of await this.users(boss)) {
        if (Name === HELPER.username) must(await web("DELETE", `${at}/Users/${Id}`, as("owner", boss)), "the earlier helper");
      }
      const password = secret();
      // It tells screens what to play. Hidden: nobody has to see it when a television asks who is watching.
      await this.user(boss, HELPER.username, password, { EnableRemoteControlOfOtherUsers: true, IsHidden: true });
      return this.signIn("assistant", HELPER.username, password);
    },
  };
}

async function films({ at, owner, family, key, title, language, country }) {
  const app = jellyfin(at);
  note("Waiting for its first answer");
  // It says that it is healthy long before its wizard answers.
  const { StartupWizardCompleted: owned } = await until("Jellyfin's first answer", async () => {
    const { status, data } = await web("GET", `${at}/System/Info/Public`, { seconds: 5 });
    if (status !== 200 || !data.Version) return null;
    return data.StartupWizardCompleted || (await web("GET", `${at}/Startup/Configuration`, { ...as("owner"), seconds: 5 })).status === 200 ? data : null;
  });
  if (!owned) {
    note("Making your account");
    const step = async (method, path, json) => must(await web(method, `${at}${path}`, { ...as("owner"), json }), path.split("?")[0]);
    await step("POST", "/Startup/Configuration", { ServerName: title, UICulture: language === "en" ? "en-US" : language, MetadataCountryCode: country, PreferredMetadataLanguage: language });
    await step("GET", "/Startup/User"); // This makes the first user. The next call only gives it its name.
    await step("POST", "/Startup/User", { Name: owner.username, Password: owner.password });
    // Before the wizard ends: its end starts the first search for films, and a wish to search again during a search is lost.
    if (!(await step("GET", "/Library/VirtualFolders")).some(({ Name }) => Name === "Films")) {
      await step("POST", `/Library/VirtualFolders?${new URLSearchParams({ name: "Films", collectionType: "movies", paths: "/media/Films", refreshLibrary: "false" })}`, { LibraryOptions: { EnableRealtimeMonitor: true, PreferredMetadataLanguage: language, MetadataCountryCode: country } });
    }
    await step("POST", "/Startup/RemoteAccess", { EnableRemoteAccess: true });
    await step("POST", "/Startup/Complete");
  }
  const { key: boss } = await app.signIn("owner", owner.username, owner.password) ?? strange("Jellyfin");

  // For the televisions. It keeps what was seen, so it is never made anew.
  if (!(await app.users(boss)).some(({ Name }) => Name === family.username)) await app.user(boss, family.username, family.password, { EnableRemoteControlOfOtherUsers: false });
  const own = key && await web("GET", `${at}/Users/Me`, as("assistant", key));
  const me = own?.status === 200 ? { id: own.data.Id, key } : (note("Making a key for the assistant"), await app.helper(boss));
  // Null if somebody gave it another password. Then nobody knows which films were seen, and everything else works.
  const all = await app.signIn("family", family.username, family.password);
  await web("POST", `${at}/Sessions/Logout`, as("owner", boss));
  return { key: me.key, me: me.id, familyKey: all?.key ?? null };
}

async function connectFilms({ at, key }) {
  const { status, data } = await knock(`${at}/System/Info/Public`);
  if (status !== 200 || !/jellyfin/i.test(data?.ProductName ?? "")) throw new Problem("Something answers at this address, but it isn't Jellyfin.");
  const { status: may } = await web("GET", `${at}/Users`, as("owner", key));
  if (may !== 200) throw new Problem("This is a Jellyfin, but it doesn't accept the key. Copy the whole key and try again.");
  const me = await jellyfin(at).helper(key);
  return { key: me.key, me: me.id, name: data.ServerName, replaced: true };
}

// ---- Paperless -----------------------------------------------------------------------------------------------------

async function papers({ at, owner, key, currency }) {
  const signIn = async (username, password) => {
    const { status, data } = await web("POST", `${at}/api/token/`, { form: { username, password }, seconds: 10 });
    if (status === 200) return data.token;
    // Its first account is made at the start, before it answers.
    if (status === 400) return null;
    throw new Error(`the sign-in: ${status}`);
  };
  note("Waiting for its first answer");
  const { boss } = await until("Paperless's first answer", async () => ({ boss: await signIn(owner.username, owner.password) }));
  if (!boss) strange("Paperless");

  const api = async (method, path, json) => must(await web(method, `${at}/api/${path}`, { headers: { authorization: `Token ${boss}`, accept: "application/json; version=10" }, json }), `${method} ${path}`);
  /** The one with this name, or a new one. */
  const make = async (kind, called, more) => {
    const { results } = await api("GET", `${kind}/?page_size=1000`);
    return results.find((one) => Object.entries(called).every(([key, value]) => one[key] === value)) ?? api("POST", `${kind}/`, { ...called, ...more });
  };
  note("Preparing it for bills and papers");
  const amount = await make("custom_fields", { name: "Amount" }, { data_type: "monetary", extra_data: { default_currency: currency } });
  const due = await make("custom_fields", { name: "Pay by" }, { data_type: "date" });
  const toPay = await make("tags", { name: "To pay" }, { color: "#e8a33d", matching_algorithm: 0, owner: null });

  const works = key && (await web("GET", `${at}/api/documents/?page_size=1`, { headers: { authorization: `Token ${key}` } })).status === 200;
  const password = secret();
  // It may read, add and file papers, and see how far the reading of its own is. It can't delete or share any, and it sees nobody's account.
  const rights = ["view_document", "add_document", "change_document", "view_tag", "add_tag", "view_correspondent", "add_correspondent", "view_documenttype", "add_documenttype", "view_customfield", "view_paperlesstask"];
  const helper = await make("users", { username: HELPER.username }, { password, is_superuser: false, is_staff: false, user_permissions: rights });
  if (rights.some((right) => !helper.user_permissions.includes(right))) await api("PATCH", `users/${helper.id}/`, { user_permissions: rights });
  if (!works) {
    note("Making a key for the assistant");
    key = await signIn(HELPER.username, password);
    if (!key) {
      // It was there already. Papers are open to this very user, so it stays and gets a new password.
      await api("PATCH", `users/${helper.id}/`, { password });
      key = await signIn(HELPER.username, password);
    }
  }
  // A paper belongs to whoever put it in, and nobody else sees it. This opens each new one to the assistant.
  await make("workflows", { name: "Switchyard: open new papers to the assistant" }, {
    order: 1, enabled: true, triggers: [{ type: 2, sources: ["1", "2", "3", "4"] }], actions: [{ type: 1, assign_view_users: [helper.id], assign_change_users: [helper.id] }],
  });
  return { key, amount: amount.id, due: due.id, toPay: toPay.id };
}

// --------------------------------------------------------------------------------------------------------------------

const parts = [];
for await (const part of process.stdin) parts.push(part);
const { do: what, ...input } = JSON.parse(Buffer.concat(parts).toString("utf8"));
try {
  say({ done: await { lights, films, papers, connectLights, connectFilms }[what](input) });
} catch (error) {
  say(error instanceof Problem ? { problem: error.message } : { failed: error instanceof Error ? error.message : String(error) });
}
process.exit(0);
