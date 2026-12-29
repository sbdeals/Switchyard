#!/usr/bin/env node
// Installs this checkout on a new, empty Ubuntu server and uses it the way a
// person would. GitHub runs it: .github/workflows/server-test.yml
//
//   node scripts/ci/server-test.mjs fresh|upgrade|rescue|restart --server USER@ADDRESS --key FILE
//     --cli FILE.tgz --image FILE.tar --tag TAG [--public] [--out DIR]
//
//   fresh     install as the README says, deploy apps and open their links,
//             restart Docker, stop, start again, start over
//   upgrade   install the published version, deploy apps, upgrade to this checkout
//   rescue    finish an install that version 0.2.0 left without an admin account
//   restart   install, deploy apps, restart the server, and cut its power
//
//   --server  the server
//   --key     the private SSH key for it
//   --cli     this checkout's CLI, from `npm pack` in cli/
//   --image   this checkout's dashboard, from `docker save`
//   --tag     that image's tag, which must not be a published one
//   --public  the server has a public address: open its links as anyone would,
//             and check their certificates
//   --out     folder for the screenshots
//
// It takes over the server, so it only starts where Docker and Node aren't
// installed. Needs sudo without a password there, and playwright-core with
// Chromium here.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { chromium } from "playwright-core";

const { positionals: [scenario], values: options } = parseArgs({
  allowPositionals: true,
  options: {
    cli: { type: "string" },
    image: { type: "string" },
    tag: { type: "string" },
    out: { type: "string", default: "." },
    server: { type: "string", default: "" },
    key: { type: "string", default: "" },
    public: { type: "boolean", default: false },
  },
});
const scenarios = { fresh, upgrade, rescue, restart };
if (!scenarios[scenario] || !/^[^@]+@[\d.]+$/.test(options.server) || !options.key || !options.cli || !options.image || !options.tag) {
  console.error("Usage: server-test.mjs fresh|upgrade|rescue|restart --server USER@ADDRESS --key FILE\n"
    + "         --cli FILE.tgz --image FILE.tar --tag TAG [--public] [--out DIR]");
  process.exit(2);
}

mkdirSync(options.out, { recursive: true });
// What the server needs. It gets the same path there.
const scratch = mkdtempSync(join(tmpdir(), "server-test-"));
const installScript = join(scratch, "install.sh");
const cli = join(scratch, "cli.tgz");
const dashboard = join(scratch, "dashboard.tar");
copyFileSync(new URL("../../install.sh", import.meta.url), installScript);
copyFileSync(options.cli, cli);
copyFileSync(options.image, dashboard);

const email = "owner@example.com";
let password = `${randomBytes(12).toString("hex")}-Aa1`;
const hide = (text) => text.replaceAll(password, "***").replace(/(admin .* )\S+(?= \((?:also )?stored)/g, "$1***");

// ---- running commands ------------------------------------------------------

const loginPath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const [, address] = options.server.split("@");
const ssh = [
  "-i", resolve(options.key), "-o", `UserKnownHostsFile=${scratch}/known-hosts`, "-o", "StrictHostKeyChecking=accept-new",
  "-o", `ControlPath=${scratch}/connection`, "-o", "ConnectTimeout=5", "-o", "ServerAliveInterval=5", "-o", "LogLevel=ERROR",
];
const quoted = (text) => `'${text.replaceAll("'", "'\\''")}'`;

/**
 * Runs a command on the server, or `here`, shows its output and returns it.
 * Throws when it fails, unless `mayFail`, or prints nothing for `minutes`.
 */
function run(command, args = [], { path = loginPath, mayFail = false, quiet = false, minutes = 5, onOutput, here = false } = {}) {
  const line = hide([command, ...args].join(" "));
  if (!quiet) console.log(`$ ${line}`);
  const overSsh = [...ssh, options.server, ["env", `PATH=${path}`, "LANG=C.UTF-8", "TERM=xterm", command, ...args].map(quoted).join(" ")];
  return new Promise((done, fail) => {
    const child = spawn(...here ? [command, args] : ["ssh", overSsh],
      { env: { PATH: loginPath }, stdio: [onOutput ? "pipe" : "ignore", "pipe", "pipe"] });
    let out = "";
    let timer;
    const waitForMore = () => {
      clearTimeout(timer);
      timer = setTimeout(() => fail(new Error(`\`${line}\` printed nothing for ${minutes} minutes.\n${hide(out).slice(-2000)}`)), minutes * 60_000);
    };
    waitForMore();
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8").on("data", (text) => {
        waitForMore();
        out += text;
        if (!quiet) process.stdout.write(hide(text));
        onOutput?.(out, child.stdin);
      });
    }
    child.on("error", fail);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 || mayFail) done({ code, out });
      else fail(new Error(`\`${line}\` ended with code ${code}.\n${hide(out).slice(-2000)}`));
    });
  });
}

/** Runs a shell command in a terminal and types each answer when its question appears. */
async function inTerminal(command, answers, path) {
  console.log(`$ ${command}`);
  const waiting = [...answers];
  let read = 0;
  const { out } = await run("script", ["--quiet", "--return", "--command", `stty cols 100 rows 40; ${command}`, "/dev/null"], {
    path, quiet: true,
    onOutput(output, keyboard) {
      if (!waiting.length || !stripVTControlCharacters(output.slice(read)).includes(waiting[0][0])) return;
      const [, answer] = waiting.shift();
      read = output.length;
      setTimeout(() => keyboard.write(`${answer}\r`), 300);
    },
  });
  // A terminal redraws its lines. Show each one once.
  const lines = stripVTControlCharacters(out.replace(/\x1b\[\d*[A-K]/g, "\n")).split(/[\r\n]+/).map((line) => line.trimEnd());
  console.log(hide(lines.filter((line, i) => line && !/^[◒◐◓◑]/.test(line) && line !== lines[i - 1]).join("\n")));
  assert.deepEqual(waiting.map(([question]) => question), [], "Some questions never came.");
  return out;
}

const quiet = { quiet: true };
const here = { ...quiet, here: true };

/** Opens the connection that all commands share, and the way to both dashboards that the guide describes. */
const connect = () => until("a connection to the server", () => run("ssh", [
  ...ssh, "-M", "-N", "-f", "-o", "ExitOnForwardFailure=yes",
  "-L", "3000:localhost:3000", "-L", "3300:localhost:3300", "-L", "3001:127.0.0.1:3001", options.server,
], here), 300);

/** Copies something from the scratch folder to the same place on the server. */
const copyOver = (path) => run("scp", [...ssh, "-r", path, `${options.server}:${path}`], here);

const docker = async (...args) => (await run("sudo", ["docker", ...args], quiet)).out.trim();
const switchyard = (args, settings) => run("sudo", ["switchyard", ...args], settings);

/** Tries every second until `check` returns something, and returns it. */
async function until(what, check, seconds = 120) {
  for (const end = Date.now() + seconds * 1000; ; await sleep(1000)) {
    let problem = "";
    try {
      const found = await check();
      if (found) return found;
    } catch (error) {
      problem = ` ${error.message}`;
    }
    if (Date.now() > end) throw new Error(`Waited ${seconds} s, but ${what} didn't happen.${problem}`);
  }
}

const results = [];
const measured = [];

async function step(name, action) {
  const result = { name, notes: [] };
  results.push(result);
  const started = Date.now();
  console.log(`::group::${name}`);
  try {
    await action((note) => {
      result.notes.push(note);
      console.log(`→ ${note}`);
    });
    result.ok = true;
  } finally {
    result.seconds = Math.round((Date.now() - started) / 1000);
    console.log(`::endgroup::\n${result.ok ? "✔" : "✘"} ${name} (${result.seconds} s)`);
  }
}

// ---- installing ------------------------------------------------------------

// install.sh asks npx for the newest published CLI. This stands in for npx, and
// starts the CLI and the dashboard from this checkout instead.
writeFileSync(join(scratch, "npx"), `#!/bin/bash
set -euo pipefail
PATH="\${PATH#*:}"
docker load --quiet --input '${dashboard}'
shift 2 # --yes switchyard-cli@latest
exec npx --yes --package '${cli}' switchyard "$@"
`, { mode: 0o755 });
const withThisCheckout = `${scratch}:${loginPath}`;
const upWithThisCheckout = () => run("sudo", [
  "env", `PATH=${withThisCheckout}`, "npx", "--yes", "switchyard-cli@latest", "up", "--headless", "--tag", options.tag,
]);

async function startsEmpty() {
  await connect();
  await copyOver(scratch);
  for (const tool of ["docker", "node"]) {
    const { code, out } = await run("bash", ["-c", `command -v ${tool}`], { mayFail: true, quiet: true });
    assert.notEqual(code, 0, `${tool} is already installed: ${out}`);
  }
  const { out } = await run("sudo", ["ss", "--no-header", "--listening", "--tcp", "--numeric", "--processes"], quiet);
  assert.deepEqual(out.split("\n").filter((line) => /:(80|443|3000|3001)\s/.test(line)), [], "Something uses a port that Switchyard needs.");
}

/** Holds the locks of apt, like a new server that installs its own updates. */
const installsItsUpdates = (seconds) => run("sudo", ["python3", "-c", `
import fcntl, time
locks = [open(f"/var/lib/{name}", "w") for name in ("apt/lists/lock", "dpkg/lock-frontend")]
for lock in locks: fcntl.lockf(lock, fcntl.LOCK_EX)
time.sleep(${seconds})`], quiet);

async function useGeneratedPassword() {
  password = JSON.parse((await run("sudo", ["cat", "/etc/switchyard/config.json"], quiet)).out).adminPassword;
}

const dashboardVersion = async () => (await (await fetch("http://127.0.0.1:3001/api/health")).json()).version;

// ---- Dokploy's API ---------------------------------------------------------

let dokploy = "http://localhost:3000";
let cookie = "";

async function api(path, body) {
  const ask = (route, data) => fetch(`${dokploy}/api/${route}`, {
    method: data ? "POST" : "GET",
    headers: { "content-type": "application/json", origin: dokploy, cookie },
    body: data && JSON.stringify(data),
  });
  let response = cookie ? await ask(path, body) : { status: 401 };
  if (response.status === 401) {
    cookie = "";
    const signIn = await until("a sign-in to Dokploy", async () => {
      const answer = await ask("auth/sign-in/email", { email, password });
      return answer.status !== 429 && answer; // It allows three in ten seconds, for all people together.
    });
    assert(signIn.ok, `Dokploy refused the sign-in: ${signIn.status} ${(await signIn.text()).slice(0, 200)}`);
    cookie = signIn.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
    response = await ask(path, body);
  }
  const text = await response.text();
  assert(response.ok, `${path}: ${response.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

/** All services of these kinds: "applications", "postgres" or "compose". */
const services = async (...kinds) => (await api("project.all"))
  .flatMap((project) => project.environments).flatMap((environment) => kinds.flatMap((kind) => environment[kind] ?? []));
const everyName = async () => (await services("applications", "postgres", "compose")).map(({ name }) => name).sort();

// ---- apps ------------------------------------------------------------------

/** The apps' and databases' Swarm services and whether they run, without Dokploy's and Switchyard's own. */
const swarmServices = async () => (await docker("service", "ls", "--format", "{{.Name}} {{.Replicas}}")).split("\n")
  .filter((line) => line && !/^(dokploy|switchyard)/.test(line)).sort();
/** Every running container and when it started. */
const containers = async () => (await docker("inspect", "--format", "{{.Name}} {{.Id}} {{.State.StartedAt}}",
  ...(await docker("ps", "--quiet")).split("\n"))).split("\n").sort();
const containerOf = async (label, value) => (await docker("ps", "--quiet", "--filter", `label=${label}=${value}`)).split("\n")[0];

/** The Postgres database with a way to start it and to use it. */
async function theDatabase() {
  const [{ postgresId }] = await services("postgres");
  const { appName } = await api(`postgres.one?postgresId=${postgresId}`);
  const container = () => containerOf("com.docker.swarm.service.name", appName);
  const sql = (query) => until("an answer from the database", async () =>
    docker("exec", await container(), "sh", "-c", 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$0"', query));
  return {
    appName, container,
    start: () => api("postgres.deploy", { postgresId }),
    write: () => sql("create table note as select 'still here' as text"),
    check: async () => assert.equal(await sql("select text from note"), "still here", "The database lost its row."),
  };
}

/** The app from the catalog. Those are Compose stacks. */
async function theStack() {
  const [{ composeId }] = await services("compose");
  const { appName } = await api(`compose.one?composeId=${composeId}`);
  return {
    container: () => containerOf("com.docker.compose.project", appName),
    start: () => api("compose.deploy", { composeId }),
  };
}

async function folder(name, files) {
  const path = join(scratch, name);
  mkdirSync(path);
  for (const [file, content] of Object.entries(files)) writeFileSync(join(path, file), content);
  await copyOver(path);
  return path;
}

async function deploy(path) {
  const { out } = await switchyard(["deploy", path, "--project", "demo"]);
  const url = /^URL: (https?:\/\/\S+)$/m.exec(out)?.[1];
  assert(url, "The deploy didn't print a link.");
  return new URL(url).href;
}

// Without --public, only this machine can reach the server. So links are opened
// at its private address, and nobody can issue a certificate for them.
const curl = (url) => run("curl", [
  "--silent", "--show-error", "--location", "--max-time", "10",
  ...options.public ? [] : ["--insecure", "--connect-to", `::${address}:`], url,
], { ...here, mayFail: true });

/** Opens a link until its page contains `text`, and returns how many seconds that took. */
async function opens({ url, text }, seconds = 120) {
  const started = Date.now();
  let page = "";
  await until(`"${text}" on ${url}`, async () => (page = (await curl(url)).out).includes(text), seconds)
    .catch((error) => { throw new Error(`${error.message} The last answer was: ${page.trim().slice(0, 300)}`); });
  return Math.round((Date.now() - started) / 1000);
}

/** Links look like https://node-app-10-1-0-4.sslip.io, which leads to 10.1.0.4. */
const leadsTo = (url, address) => assert(address && url.includes(address.replaceAll(".", "-")), `${url} doesn't lead to ${address}.`);
// A server without a public address of its own gets links with the one that Dokploy finds out.
const leadsHere = async (url) => leadsTo(url, options.public ? address : (await api("settings.getWebServerSettings")).serverIp);

// ---- the dashboard, in a browser -------------------------------------------

const dashboardRoot = "http://127.0.0.1:3001/";

/** Each browser starts with no saved view. Exercise Settings before using the legacy deploy menu. */
async function openWorkspace(page, { published = false, checkViews = false } = {}) {
  const sidebar = page.getByRole("navigation", { name: "Switchyard" });
  const settings = sidebar.getByRole("link", { name: "Settings", exact: true });
  const talk = sidebar.getByRole("link", { name: "Talk", exact: true }).and(page.locator('[aria-current="page"]'));
  const viewSettings = page.getByRole("link", { name: "View settings", exact: true });
  const simple = page.getByRole("button", { name: "Add app (New service)", exact: true }).first();
  const pro = page.getByRole("button", { name: "New service", exact: true }).first();

  // Only the published version before an upgrade may still open directly on the canvas.
  if (published) {
    const canvas = page.getByRole("button", { name: "New service" }).first();
    await canvas.or(settings).first().waitFor();
    if (await canvas.isVisible()) return;
  }

  const choose = async (current, view, destination) => {
    await (current === "Agent" ? settings : viewSettings).click();
    await page.getByRole("button", { name: `Use ${current}`, exact: true, pressed: true }).waitFor();
    await page.getByRole("button", { name: `Use ${view}`, exact: true }).click();
    await destination.waitFor();
    if (checkViews) {
      await page.goto(dashboardRoot);
      await destination.waitFor();
    }
  };
  await talk.waitFor();
  await choose("Agent", "Simple", simple);
  if (checkViews) {
    await choose("Simple", "Pro", pro);
    await choose("Pro", "Agent", talk);
    await choose("Agent", "Simple", simple);
  }
}

async function inDashboard(screenshot, action, views) {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  page.setDefaultTimeout(90_000);
  try {
    await page.goto(dashboardRoot);
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await openWorkspace(page, views);
    await action(page);
  } catch (error) {
    console.log(`The page says: ${(await page.locator("body").innerText().catch(String)).replaceAll(/\s+/g, " ").slice(0, 1000)}`);
    throw error;
  } finally {
    await page.screenshot({ path: join(options.out, `${screenshot}.png`) });
    await browser.close();
  }
}

/** Uses the "New service" menu ("Add app" in Simple mode). Returns the link from the panel that opens then, if `linked`. */
async function add(page, choose, { linked = true } = {}) {
  await page.getByRole("button", { name: "New service" }).first().click();
  await choose(page);
  await page.getByRole("button", { name: "Close service details" }).waitFor();
  const url = linked && await page.getByText("Public URL", { exact: true }).locator("xpath=ancestor::*[.//a[@href]][1]").getByRole("link").first().getAttribute("href");
  await page.getByRole("button", { name: "Close service details" }).click();
  return url;
}

// Simple mode first asks what to add; Pro shows every source at once.
// Open the matching Simple step when it is shown, then work inside whichever dialog is open.
async function openStep(page, step) {
  const menu = page.getByRole("dialog", { name: /^(New service|Add app)$/ });
  await menu.waitFor();
  const choice = menu.getByRole("button", { name: new RegExp(`^${step}`) });
  if (await choice.count()) await choice.first().click();
}

const postgres = async (page) => {
  await openStep(page, "Add a database");
  await page.getByRole("dialog").getByRole("button", { name: /^PostgreSQL/ }).click();
};
const image = (name) => async (page) => {
  await openStep(page, "Deploy a Docker image");
  const field = page.getByRole("dialog").getByLabel("Docker image");
  await field.fill(name);
  await field.press("Enter");
};
const repo = (url) => async (page) => {
  await openStep(page, "From a public Git link");
  const field = page.getByRole("dialog").getByLabel("Git repository URL");
  await field.fill(url);
  await field.press("Enter");
};
const fromCatalog = (name) => async (page) => {
  await openStep(page, "App catalog");
  // Community templates such as Uptime Kuma live under the Community tab.
  const community = page.getByRole("tab", { name: /^Community/ });
  if (await community.count()) await community.first().click();
  await page.getByLabel("Search app catalog").fill(name);
  // Each template card deploys from its own button, labelled "Deploy <name>".
  await page.getByRole("button", { name: new RegExp(`^Deploy ${name}`) }).first().click();
};

const showsRunning = async (page, ...names) => {
  for (const name of names) await page.locator(`.react-flow__node[aria-label^="${name}"][aria-label*="Running"]`).first().waitFor();
};

// ---- the tests -------------------------------------------------------------

const whoami = { text: "Hostname:" };
// It listens on 8080. The dashboard learns that from the image once it's there, because it doesn't ask this registry.
const imageWithPort = image("quay.io/nginx/nginx-unprivileged:alpine");

/** Installs this checkout and adds every kind of app. */
async function installAndDeploy() {
  await step("The machine is empty: no Docker, no Node, free ports", startsEmpty);

  await step("Install with the command from the README and answer its questions", async (note) => {
    const updates = scenario === "fresh" && installsItsUpdates(20); // Not every new server does that by itself.
    await sleep(2000);
    const out = await inTerminal(`cat '${installScript}' | bash -s -- --tag ${options.tag}`, [
      ["Admin email", email],
      ["Admin password", "too-weak1"], ["Use at least 8 characters", "\x7f".repeat(9)], // Delete it: Switchyard generates one.
      ["Claude Code CLI not found", "n"],
    ], withThisCheckout);
    await updates;
    const waited = /probably its own updates\. Waiting/.test(out);
    if (updates) assert(waited, "It didn't wait for the other install.");
    else note(waited ? "waited for the server's own updates" : "the server wasn't installing updates");
    await useGeneratedPassword();
    assert.equal(await dashboardVersion(), options.tag);
    note(`Docker ${await docker("version", "--format", "{{.Server.Version}}")}, Dokploy ${await api("settings.getDokployVersion")}`);
    await run("sudo", ["npm", "install", "--global", cli]);
  });

  const node = await folder("node-app", {
    "package.json": JSON.stringify({ name: "node-app", private: true, scripts: { start: "node server.js" } }),
    "server.js": 'require("node:http").createServer((_, page) => page.end(`hello from a folder, ${process.env.GREETING}`)).listen(process.env.PORT);\n',
  });
  const dockerfile = await folder("dockerfile-app", {
    Dockerfile: 'FROM traefik/whoami\nEXPOSE 8080\nCMD ["--port", "8080", "--name", "from a Dockerfile"]\n',
  });
  const apps = [];
  const appears = async (app, note) => {
    apps.push(app);
    // Traefik asks for a certificate once. After a refusal, it only asks again when it restarts or gets another app.
    const seconds = options.public && await opens(app, 120).catch(async () => {
      note(`no certificate yet, so Traefik asks again: ${stripVTControlCharacters(await docker("logs", "dokploy-traefik")).match(/urn:ietf:params:acme.*?(?=" ACME)/g)?.at(-1) ?? "its log has no reason"}`);
      await docker("restart", "dokploy-traefik");
    });
    note(`its link opened after ${seconds || await opens(app, 300)} s`);
  };

  await step("Deploy a Node app from a folder", async (note) => {
    await appears({ url: await deploy(node), text: "hello from a folder" }, note);
    await leadsHere(apps[0].url);
  });

  await step("Give it a variable", async () => {
    await switchyard(["variables", "set", "GREETING=and from a variable", "--service", "node-app", "--deploy"]);
    apps[0].text += ", and from a variable";
    await opens(apps[0], 300);
  });

  await step("Deploy an app with its own Dockerfile and port", async (note) => {
    await appears({ url: await deploy(dockerfile), text: "Name: from a Dockerfile" }, note);
  });

  let database;
  let stack;
  await step("In the dashboard: switch views, check saved views and add a database", async () => {
    await inDashboard("1-database", async (page) => {
      await showsRunning(page, "node-app", "dockerfile-app");
      await add(page, postgres, { linked: false });
      await showsRunning(page, "postgres");
    }, { checkViews: true });
    database = await theDatabase();
    await database.write();
  });

  await step("In the dashboard: add a Docker image with its own port", async (note) => {
    await inDashboard("2-image", async (page) => {
      await appears({ url: await add(page, imageWithPort), text: "Welcome to nginx!" }, note);
      await showsRunning(page, "nginx");
    });
  });

  await step("In the dashboard: paste a GitHub address", async (note) => {
    await inDashboard("3-github", async (page) => {
      const url = await add(page, repo("https://github.com/traefik/whoami"));
      await appears({ ...whoami, url }, note);
      await leadsHere(url);
      await showsRunning(page, "whoami");
    });
  });

  await step("In the dashboard: add an app from the catalog", async (note) => {
    await inDashboard("4-catalog", async (page) => {
      const url = await add(page, fromCatalog("Uptime Kuma"));
      leadsTo(url, (await api("settings.getWebServerSettings")).serverIp); // Dokploy finds out the address itself.
      await appears({ text: "Uptime Kuma", url }, note);
      await showsRunning(page, "uptime-kuma");
    });
    stack = await theStack();
  });

  const everythingWorks = async () => {
    for (const app of apps) await opens(app);
    await database.check();
  };
  return { apps, node, dockerfile, database, stack, everythingWorks };
}

async function fresh() {
  const { apps, node, dockerfile, database, stack, everythingWorks } = await installAndDeploy();

  await step("Restart Docker: everything comes back by itself", async (note) => {
    const started = Date.now();
    await run("sudo", ["systemctl", "restart", "docker"]);
    await until("the dashboard coming back", dashboardVersion, 240);
    await everythingWorks();
    note(`after ${Math.round((Date.now() - started) / 1000)} s`);
  });

  await step("Restart Docker, and run `switchyard up` right away", async () => {
    await run("sudo", ["systemctl", "restart", "docker"]);
    await switchyard(["up", "--headless"]);
    await everythingWorks();
  });

  await step("`switchyard up` again changes nothing", async () => {
    const before = await containers();
    await switchyard(["up", "--headless"]);
    assert.deepEqual(await containers(), before);
  });

  await step("Measure", async () => {
    measured.push(await docker("stats", "--no-stream", "--format", "table {{.Name}}\t{{.MemUsage}}"));
    measured.push((await run("free", ["--mega"], quiet)).out, await docker("system", "df"));
  });

  await step("`switchyard down` asks first, and Enter means no", async () => {
    const { code, out } = await switchyard(["down"], { mayFail: true });
    assert.notEqual(code, 0);
    assert.match(out, /requires --yes/);
    assert.match(await inTerminal("sudo switchyard down", [["Stop the control plane anyway?", ""]]), /Nothing changed/);
    await everythingWorks();
  });

  const names = await everyName();
  const running = await swarmServices();
  await step("`switchyard down` stops Dokploy and leaves the apps running", async (note) => {
    await inTerminal("sudo switchyard down", [["Stop the control plane anyway?", "y"]]);
    assert.deepEqual(await swarmServices(), running);
    assert(await stack.container(), "The app from the catalog stopped.");
    await database.check();
    note((await curl(apps[0].url)).out.includes(apps[0].text) ? "links still open" : "links don't open meanwhile");
  });

  await step("`switchyard up` refuses, says why, and changes nothing", async () => {
    const { code, out } = await switchyard(["up", "--headless"], { mayFail: true });
    assert.notEqual(code, 0);
    assert.match(out, /Found Dokploy's data from an earlier install/);
    assert.match(out, /switchyard up --force/);
    assert.deepEqual(await swarmServices(), running);
  });

  await step("`switchyard up --force` brings back the projects, but not the apps", async () => {
    const signedIn = cookie;
    await switchyard(["up", "--headless", "--force"]);
    assert.deepEqual(await everyName(), names, "Services are missing in Dokploy.");
    assert.equal(cookie, signedIn, "Dokploy has a new secret: people who were signed in aren't any more.");
    assert.deepEqual(await swarmServices(), [], "Apps are still running. The guide says only Compose stacks do.");
    assert(await stack.container(), "The app from the catalog stopped. The guide says Compose stacks keep running.");
  });

  await step("Deploying again brings the apps, their variables and their data back", async () => {
    assert.equal(await deploy(node), apps[0].url);
    assert.equal(await deploy(dockerfile), apps[1].url);
    for (const { name, applicationId } of await services("applications")) {
      if (/^(whoami|nginx)/.test(name)) await api("application.deploy", { applicationId });
    }
    await stack.start();
    await database.start();
    await everythingWorks();
  });

  await step("Start over with `switchyard down --purge`, on another port", async (note) => {
    const volumes = async (wanted) => (await docker("volume", "ls", "--format", "{{.Name}}")).split("\n").filter((name) => wanted.test(name));
    await switchyard(["down", "--purge", "--yes"]);
    assert.deepEqual(await volumes(/^(dokploy|switchyard)/), []);
    await database.check();
    await run("sudo", ["systemd-run", "--unit=other", "python3", "-m", "http.server", "3000"], quiet);
    await until("another program on port 3000", () => fetch("http://localhost:3000"));
    const { code, out } = await switchyard(["up", "--headless", "--dokploy-port", "3300"], { mayFail: true });
    await run("sudo", ["systemctl", "stop", "other"], quiet);
    assert.notEqual(code, 0);
    assert.match(out, /installer needs ports 80, 443 and 3000, but port 3000 is already in use/);
    await switchyard(["up", "--headless", "--email", email, "--dokploy-port", "3300"]);
    await useGeneratedPassword();
    dokploy = "http://localhost:3300";
    cookie = "";
    assert.deepEqual(await everyName(), [], "Dokploy still lists old services.");
    assert.deepEqual(await swarmServices(), [], "The warning says running apps are removed.");
    assert(await stack.container(), "The app from the catalog stopped. The warning says Compose stacks keep running.");
    assert.equal((await volumes(new RegExp(`^${database.appName}`))).length, 1, "The database's volume is gone.");
    await assert.rejects(fetch("http://localhost:3000"), "Port 3000 is still open.");
    note("Dokploy answers on port 3300, and 3000 is closed");
  });

  await step("`switchyard up --dokploy-port 3000` moves the running Dokploy back", async () => {
    await switchyard(["up", "--headless", "--dokploy-port", "3000"]);
    dokploy = "http://localhost:3000";
    cookie = "";
    await everyName();
    await assert.rejects(fetch("http://localhost:3300"), "Port 3300 is still open.");
    await inDashboard("5-moved", (page) => add(page, postgres, { linked: false }));
    assert.equal((await everyName()).length, 1);
  });
}

async function restart() {
  const { everythingWorks } = await installAndDeploy();
  const bootId = async () => (await run("cat", ["/proc/sys/kernel/random/boot_id"], quiet)).out;
  for (const [name, command] of [
    ["Restart the server: everything comes back by itself", "systemctl reboot"],
    ["Cut the server's power: everything comes back by itself", "echo b > /proc/sysrq-trigger"],
  ]) {
    await step(name, async (note) => {
      const before = await bootId();
      const started = Date.now();
      await run("sudo", ["sh", "-c", `(sleep 1; ${command}) > /dev/null 2>&1 &`]);
      await run("ssh", [...ssh, "-O", "exit", options.server], { ...here, mayFail: true });
      await until("the restart", async () => await bootId() !== before, 300);
      await connect();
      await until("the dashboard coming back", dashboardVersion, 300);
      await everythingWorks();
      note(`after ${Math.round((Date.now() - started) / 1000)} s`);
    });
  }
}

async function upgrade() {
  await step("The machine is empty: no Docker, no Node, free ports", startsEmpty);

  await step("Install the published version with the command from the README", async (note) => {
    await run("bash", ["-c", `cat '${installScript}' | bash -s -- --email ${email} --password ${password}`]);
    note(`Switchyard ${await dashboardVersion()}, Dokploy ${await api("settings.getDokployVersion")}`);
  });

  const app = { text: "It works!" };
  const nginx = { text: "Welcome to nginx!" };
  let database;
  let wrongPort;
  await step("In its dashboard: add apps and a database", async () => {
    wrongPort = await dashboardVersion() === "0.2.0"; // It only knows a few images' ports.
    await sleep(11_000); // 0.2.0 doesn't wait when three sign-ins in ten seconds were too many for Dokploy.
    await inDashboard("1-published", async (page) => {
      app.url = await add(page, image("httpd:alpine"));
      nginx.url = await add(page, imageWithPort);
      await add(page, postgres, { linked: false });
      await showsRunning(page, "httpd", "nginx", "postgres");
    }, { published: true });
    await opens(app);
    await opens(wrongPort ? { ...nginx, text: "Bad Gateway" } : nginx);
    database = await theDatabase();
    await database.write();
  });

  await step("Upgrade while the app is in use", async (note) => {
    const containers = await docker("ps", "--quiet", "--filter", "label=com.docker.swarm.service.name");
    let upgrading = true;
    let lastOpened = Date.now();
    let longestGap = 0;
    const visitor = (async () => {
      for (; upgrading; await sleep(250)) {
        const opened = (await curl(app.url)).out.includes(app.text);
        longestGap = Math.max(longestGap, Date.now() - lastOpened);
        if (opened) lastOpened = Date.now();
      }
    })();
    try {
      await upWithThisCheckout();
    } finally {
      upgrading = false;
      await visitor;
    }
    assert.equal(await dashboardVersion(), options.tag);
    assert.equal(await docker("ps", "--quiet", "--filter", "label=com.docker.swarm.service.name"), containers, "The upgrade restarted a service.");
    await database.check();
    note(`the app's link was opened several times a second, with ${(longestGap / 1000).toFixed(1)} s at most from one success to the next`);
    assert(longestGap < 10_000, "Restarting Traefik should take a few seconds.");
  });

  await step("In the new dashboard: repair a link to the wrong port, and add an app", async (note) => {
    await inDashboard("2-upgraded", async (page) => {
      await showsRunning(page, "httpd", "nginx", "postgres");
      if (wrongPort) {
        await page.locator('.react-flow__node[aria-label^="nginx"]').click();
        await page.getByRole("button", { name: "Use port 8080" }).click();
        await page.getByRole("button", { name: "Close service details" }).click();
      }
      await opens(nginx);
      const url = await add(page, repo("https://github.com/traefik/whoami"));
      note(`the new app's link opened after ${await opens({ ...whoami, url }, 300)} s`);
    });
  });
}

/** Since 0.31.5, Dokploy refuses the passwords that Switchyard 0.2.0 generates. */
async function rescue() {
  await step("The machine is empty: no Docker, no Node, free ports", startsEmpty);

  await step("Version 0.2.0 can't create the admin account", async () => {
    const { code, out } = await run("bash", [
      "-c", `sed 's/switchyard-cli@latest/switchyard-cli@0.2.0/' '${installScript}' | bash -s -- --email ${email}`,
    ], { mayFail: true });
    assert.notEqual(code, 0);
    assert.match(out, /registration was rejected/);
  });

  await step("`switchyard up` with this checkout creates it", async () => {
    await upWithThisCheckout();
    await useGeneratedPassword();
    assert.equal(await dashboardVersion(), options.tag);
    await inDashboard("rescued", async () => {});
  });
}

// ---- go --------------------------------------------------------------------

const started = Date.now();
let failure;
try {
  await scenarios[scenario]();
} catch (error) {
  failure = hide(String(error.message));
  console.error(hide(error.stack));
  console.log("::group::State of the machine");
  for (const command of [
    "docker service ls", "docker ps --all", "docker service ps --no-trunc dokploy", "docker service logs --tail 80 dokploy",
    "docker logs --tail 80 switchyard", "docker logs --tail 80 dokploy-traefik", "ss --listening --tcp --numeric --processes", "free --mega", "df --human-readable /",
  ]) await run("sudo", command.split(" "), { mayFail: true, minutes: 1 }).catch(console.error);
  console.log("::endgroup::");
}

const code = (text) => ["", "```text", text.trim(), "```"];
const summary = [
  `### ${failure ? "✘ Failed" : "✔ Works"}: ${scenario}, ${Math.round((Date.now() - started) / 60_000)} minutes`,
  "", "| | Step | Time | |", "|---|---|---|---|",
  ...results.map((result) => `| ${result.ok ? "✔" : "✘"} | ${result.name} | ${result.seconds} s | ${result.notes.join("; ")} |`),
  "", options.public ? "Links were opened from another machine, and their certificates were checked."
    : "This machine can't be reached from outside, so the links' certificates weren't checked.",
  ...(failure ? code(failure) : []), ...measured.flatMap(code), "",
].join("\n");
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
process.exit(failure ? 1 : 0);
