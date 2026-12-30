import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs, { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { defaultConfig, ensureLocalIngress, ensureSwitchyard, isStrongPassword, listenErrorMeansFree, loadConfig, renderContainer, saveConfig, upCommand, usingColima } from "../dist/lib.js";

const host = (port) => ({ Protocol: "tcp", TargetPort: 3000, PublishedPort: port, PublishMode: "host" });

/** Changes the settings the way `docker service update` does. */
function update(ports, args) {
  const given = (flag) => args.flatMap((arg, i) => arg === flag ? [Object.fromEntries(args[i + 1].split(",").map((part) => part.split("=")))] : []);
  const kept = ports.filter((port) => !given("--publish-rm").some((rm) => rm.mode === port.PublishMode &&
    Number(rm.target) === port.TargetPort && (rm.protocol ?? "tcp") === (port.Protocol ?? "tcp")));
  const added = given("--publish-add").map((add) => ({ ...host(Number(add.published)), PublishMode: add.mode }));
  // Docker doesn't add a port that was in the settings already, even if it's being removed.
  return [...kept, ...added.filter((add) => !ports.some((port) => port.PublishedPort === add.PublishedPort && port.PublishMode === add.PublishMode))];
}

/**
 * `up` with a fake Docker, up to the sign-in. `ports` are the ones in the settings
 * of an existing Dokploy, `busy` the ones in use, `launcher` its exit code,
 * `accepts` the admin's password, `volume` one that's already there,
 * `account` the stored one, and `newAccount` says that Dokploy has none yet.
 * `docker` answers a command in another way than below. `version` is the running dashboard's.
 */
function setup(t, { ports, busy = [], launcher = 0, platform = "linux", dashboard = false, accepts, volume, account = { adminEmail: "admin@example.test", adminPassword: "Fixture-1" }, dockerOff = false, newAccount = false, docker = () => undefined, version, hostIp = "" }) {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-ports-"));
  const original = process.env.SWITCHYARD_CONFIG;
  process.env.SWITCHYARD_CONFIG = join(dir, "config.json");
  saveConfig({ ...defaultConfig(), platform, skipTraefik: false, store: false, ...account });

  t.mock.method(net, "createServer", () => Object.assign(new EventEmitter(), {
    unref() {},
    close(done) { done(); },
    listen({ port }, done) {
      if (busy.includes(port)) this.emit("error", Object.assign(new Error("in use"), { code: "EADDRINUSE" }));
      else done();
    },
  }));

  const state = { ports, updates: 0, requests: [], context: "desktop-linux npipe:////./pipe/dockerDesktopLinuxEngine", targets: [] };
  const run = (command, args) => {
    if (args.some((arg) => arg.endsWith("dokploy-up.sh")) && !launcher) {
      dockerOff = false;
      state.ports ??= [host(3000)];
    }
    if (command !== "docker") return { code: launcher, stdout: args[0]?.endsWith("host-ip.sh") ? hostIp : "" };
    if (dockerOff) return { code: 1 };
    if (args[0] === "context") return { stdout: state.context };
    if (args[0] === "info") return docker(args) ?? { stdout: '["desktop","active",true,""]' };
    if (args[0] === "node" && args[1] === "ls") return { stdout: "node1" };
    if (args[0] === "network" && args[1] === "inspect" && args.at(-1).includes(".Attachable")) return { stdout: "overlay swarm true" };
    const answer = docker(args);
    if (answer) return answer;
    if (args[0] === "service" && args[1] === "inspect") {
      if (!state.ports) return { code: 1 };
      return { stdout: args.at(-1).includes("Ports") ? JSON.stringify(state.ports) : "id" };
    }
    if (args[0] === "service" && args[1] === "update") {
      state.ports = update(state.ports, args);
      state.updates++;
    }
    if (args[0] === "container" && args.includes("switchyard")) return { code: dashboard ? 0 : 1 };
    if (args[0] === "volume" && args[1] === "inspect") return { code: args[2] === volume ? 0 : 1 };
    return args.includes("inspect") ? { code: 1 } : { stdout: "active" };
  };
  t.mock.method(childProcess, "spawn", (command, args, options) => {
    if (command === "docker" && !["version", "context"].includes(args[0])) {
      state.targets.push(options.env.DOCKER_CONTEXT ?? options.env.DOCKER_HOST);
    }
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough() });
    queueMicrotask(() => {
      const { stdout = "", stderr = "", code = 0 } = run(command, args);
      child.stdout.end(stdout);
      child.stderr.end(stderr);
      child.emit("close", code);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.mock.method(globalThis, "fetch", async (url, init) => {
    state.requests.push(url);
    const port = Number(new URL(url).port);
    if (!url.includes("/api/health") && !busy.includes(port) && state.ports?.at(-1)?.PublishedPort !== port) throw new TypeError("fetch failed");
    if (url.endsWith("/settings.health")) return Response.json({ result: { data: { json: { status: "ok" } } } });
    if (url.endsWith("/settings.isAdminPresent")) return Response.json({ result: { data: { json: !newAccount } } });
    if (!url.includes("/api/")) return new Response("<!doctype html>");
    if (url.includes("/api/health")) return Response.json({ ok: true, version });
    if (accepts && url.endsWith("/sign-in/email") && JSON.parse(init.body).password === accepts) {
      return new Response("{}", { headers: { "set-cookie": "session=one; Max-Age=3600; Path=/" } });
    }
    if (newAccount && url.endsWith("/sign-up/email")) return Response.json({}, { status: isStrongPassword(JSON.parse(init.body).password) ? 200 : 400 });
    return Response.json({ message: "Admin is already created" }, { status: url.endsWith("/sign-in/email") ? 401 : 400 });
  });
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (original === undefined) delete process.env.SWITCHYARD_CONFIG;
    else process.env.SWITCHYARD_CONFIG = original;
    rmSync(dir, { recursive: true, force: true });
  });
  const stored = () => loadConfig().config;
  return { state, up: (flags = {}) => upCommand({ headless: true, ...flags }), stored, port: () => stored().dokployPort };
}

const ingress = (port) => ({ ...host(port), PublishMode: "ingress" });
test("Desktop pins one local context per attempt and refuses an implicit remote target", async (t) => {
  const { DOCKER_CONTEXT, DOCKER_HOST } = process.env;
  delete process.env.DOCKER_CONTEXT;
  delete process.env.DOCKER_HOST;
  t.after(() => {
    if (DOCKER_CONTEXT !== undefined) process.env.DOCKER_CONTEXT = DOCKER_CONTEXT;
    if (DOCKER_HOST !== undefined) process.env.DOCKER_HOST = DOCKER_HOST;
  });
  const { up, state } = setup(t, {
    platform: "docker-desktop", busy: [3000],
    docker: ([cmd]) => {
      if (cmd === "info") state.context = "other unix:///tmp/other.sock";
    },
  });
  for (const expected of ["desktop-linux", "other"]) {
    await assert.rejects(up(), /Port 3000/);
    assert.ok(state.targets.length >= 3);
    assert.deepEqual([...new Set(state.targets.splice(0))], [expected]);
    assert.equal(process.env.DOCKER_CONTEXT, undefined);
  }
  state.context = "remote ssh://example.test";
  await assert.rejects(up(), /not local/);
  state.context = "";
  await assert.rejects(up(), /identify the Docker context/);
  assert.equal(state.targets.length, 0);
});

test("Desktop preflight stops before service detection or config writes when the manager certificate expires", async (t) => {
  const { up } = setup(t, { platform: "docker-desktop", docker: ([command]) => {
    if (command === "version") return { stdout: "29" };
    assert.equal(command, "info");
    return { stdout: '["desktop","error",false,"x509: certificate has expired or is not yet valid"]' };
  } });
  const before = readFileSync(process.env.SWITCHYARD_CONFIG);
  await assert.rejects(up({ dokployPort: 3300 }), /certificate has expired/);
  assert.deepEqual(readFileSync(process.env.SWITCHYARD_CONFIG), before);
});

for (const [what, before, wanted] of [
  ["moves the port of an existing install", [host(3000)], 3300],
  ["moves it back", [host(3300)], 3000],
  ["moves it back after a move with 0.2.0", [host(3000), host(3300)], 3000],
  ["closes the old port in ingress mode too", [ingress(3000)], 3300],
  ["opens a closed port", [], 3000],
  ["opens another port than the closed one", [], 3300],
]) {
  test(`--dokploy-port ${what}`, { timeout: 20_000 }, async (t) => {
    const { up, state, port } = setup(t, { ports: before, busy: before.slice(-1).map((old) => old.PublishedPort) });
    await assert.rejects(up({ dokployPort: wanted }), /already has an admin/);
    assert.deepEqual(state.ports, [host(wanted)]);
    assert.equal(port(), wanted);
    assert.deepEqual([...new Set(state.requests.map((url) => new URL(url).origin))], [`http://localhost:${wanted}`]);
  });
}

test("--dokploy-port leaves Dokploy alone when another program uses the new port", async (t) => {
  for (const ports of [[host(3000)], []]) {
    await t.test(ports.length ? "open port" : "closed port", async (t) => {
      const { up, state, port } = setup(t, { ports, busy: [3000, 3300, 3301] });
      await assert.rejects(up({ dokployPort: 3300 }), /Port 3300 for Dokploy is already in use\. Try --dokploy-port 3302\./);
      assert.equal(state.updates, 0);
      assert.equal(port(), 3000);
    });
  }
});

const services = (args) => args[1] === "ls" ? { stdout: ["dokploy-postgres", "dokploy-redis", "dokploy"].map((Name) => JSON.stringify({ Name, Replicas: "1/1" })).join("\n") } : undefined;

function desktopEngine(t, platform, host, context) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  // Windows lacks POSIX fchmod. Only simulate this syscall while testing
  // macOS startup on a Windows runner, and verify the private config mode.
  if (original.value === "win32" && platform === "darwin") {
    t.mock.method(fs, "fchmodSync", (_fd, mode) => assert.equal(mode, 0o600));
    syncBuiltinESMExports();
  }
  Object.defineProperty(process, "platform", { configurable: true, value: platform });
  t.after(() => Object.defineProperty(process, "platform", original));
  for (const [key, value] of Object.entries({ DOCKER_HOST: host, DOCKER_CONTEXT: context })) {
    const previous = process.env[key];
    const set = v => { if (v === undefined) delete process.env[key]; else process.env[key] = v; };
    set(value);
    t.after(() => set(previous));
  }
}

const colima = "unix:///Users/test/.colima/default/docker.sock";
const orb = "unix:///Users/test/.orbstack/run/docker.sock";
const wsl = "tcp://127.0.0.1:2375";

for (const [os, name] of [["linux", "Linux"], ["win32", "Windows"]]) {
  test(`usingColima rejects a Colima socket on ${name}`, async t => {
    desktopEngine(t, os, colima);
    assert.equal(await usingColima(), false);
    desktopEngine(t, os, wsl);
    assert.equal(await usingColima(), false);
  });
}

test("Linux Swarm up skips Colima migration and republishes in host mode only on a port move", async t => {
  desktopEngine(t, "linux", colima);
  const { up, state } = setup(t, { platform: "linux", ports: [ingress(3000)] });
  await assert.rejects(up(), /already has an admin/);
  assert.equal(state.updates, 0);
  assert.deepEqual(state.ports, [ingress(3000)]);
  await assert.rejects(up({ dokployPort: 3300 }), /already has an admin/);
  assert.equal(state.updates, 1);
  assert.deepEqual(state.ports, [host(3300)]);
});

for (const [engine, os, hostUrl, context, endpoint, expected] of [
  ["Colima socket", "darwin", colima, undefined, orb, "host"],
  ["Colima profile", "darwin", orb, "colima-work", "unix:///Users/test/.colima/work/docker.sock", "host"],
  ["OrbStack context", "darwin", colima, "orbstack", orb, "ingress"],
  ["Mac Docker Desktop", "darwin", undefined, undefined, "unix:///Users/test/.docker/run/docker.sock", "ingress"],
  ["Windows Docker Desktop", "win32", undefined, undefined, "npipe:////./pipe/dockerDesktopLinuxEngine", "ingress"],
  ["WSL (loopback TCP)", "win32", wsl, undefined, wsl, "ingress"],
]) {
  test(`Desktop publishes a fresh Dokploy in ${expected} mode on ${engine}`, async t => {
    desktopEngine(t, os, hostUrl, context);
    let publish;
    const { state, up } = setup(t, { platform: "docker-desktop", docker: args => {
      if (args[0] === "node" && args[1] === "inspect") return { stdout: "10.0.0.2" };
      if (args[0] === "service" && args[1] === "create" && args.includes("dokploy")) {
        publish = args[args.indexOf("--publish") + 1];
        state.ports = [expected === "host" ? host(3010) : ingress(3010)];
      }
      return services(args);
    } });
    state.context = (context ?? "desktop-linux") + " " + endpoint;
    await assert.rejects(up({ dokployPort: 3010 }), /already has an admin/);
    assert.equal(publish, `mode=${expected},published=3010,target=3000`);
    assert.equal(await usingColima(), expected === "host");
    assert.equal(state.updates, 0);
  });
}

test("Colima migrates the existing ingress port once on the pinned engine and keeps other targets", async t => {
  desktopEngine(t, "darwin");
  const other = { ...ingress(8080), TargetPort: 8080 };
  const udp = { ...ingress(8000), Protocol: "udp" };
  const { state, up, port } = setup(t, { platform: "docker-desktop", ports: [other, udp, ingress(3010)], docker: args => {
    if (args[0] === "info") state.context = "orbstack " + orb;
    return services(args);
  } });
  for (let attempt = 0; attempt < 2; attempt++) {
    state.context = "custom " + colima;
    await assert.rejects(up(), /already has an admin/);
    assert.deepEqual(state.ports, [other, udp, host(3010)]);
    assert.equal(port(), 3010);
    assert.equal(state.updates, 1);
    assert.deepEqual([...new Set(state.targets)], ["custom"]);
  }
});

test("Colima follows a symlinked socket and refuses to overwrite a changed desired port", async t => {
  desktopEngine(t, "darwin", "unix:///var/run/docker.sock");
  const native = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, "native", path =>
    path === "/var/run/docker.sock" ? "/Users/test/.colima/work/docker.sock" : native(path));
  const { state, up } = setup(t, { platform: "docker-desktop", ports: [ingress(3010)], docker: args => {
    if (args[0] === "service" && args[1] === "inspect" && args.at(-1).startsWith("{{if .Spec.EndpointSpec")) {
      return { stdout: JSON.stringify([ingress(3020)]) };
    }
    return services(args);
  } });
  await assert.rejects(up(), /published ports changed/);
  assert.equal(state.updates, 0);
  assert.deepEqual(state.requests, []);
});

for (const [label, ports, message] of [
  ["closed", [], /port is closed/],
  ["ambiguous", [ingress(3000), ingress(3010)], /multiple ports/],
]) {
  test(`Colima leaves the ${label} port configuration unchanged`, async t => {
    desktopEngine(t, "darwin", colima);
    const { up, state } = setup(t, { platform: "docker-desktop", ports, docker: services });
    await assert.rejects(up(), message);
    assert.equal(state.updates, 0);
  });
}

test("Colima stops before HTTP checks if the mode change fails", async t => {
  desktopEngine(t, "darwin", colima);
  const { state, up } = setup(t, { platform: "docker-desktop", ports: [ingress(3010)], docker: args =>
    args[1] === "update" ? { code: 1, stderr: "private details" } : services(args) });
  await assert.rejects(up(), /Could not switch Dokploy on :3010 to host mode/);
  assert.deepEqual(state.requests, []);
});

test("Colima never retries publication on a failed inspection after the update", async t => {
  desktopEngine(t, "darwin", colima);
  const { state, up } = setup(t, { platform: "docker-desktop", ports: [ingress(3010)], docker: args =>
    state.updates > 0 && args[1] === "inspect" ? { code: 1 } : services(args) });
  await assert.rejects(up(), /Could not verify Dokploy's published ports/);
  assert.equal(state.updates, 1);
});

test("Colima restores an existing port if Docker only applied the removal", async t => {
  desktopEngine(t, "darwin", colima);
  const { state, up } = setup(t, { platform: "docker-desktop", ports: [ingress(3010)], docker: args => {
    if (args[1] === "update" && args.includes("--publish-rm")) {
      state.ports = [];
      state.updates++;
      return { code: 0 };
    }
    return services(args);
  } });
  await assert.rejects(up(), /already has an admin/);
  assert.equal(state.updates, 2);
  assert.deepEqual(state.ports, [host(3010)]);
});

// Dokploy's own guide closes the port once Dokploy has a domain.
test("`up` doesn't open a closed port of its own accord, and says at once how to do it", { timeout: 60_000 }, async (t) => {
  for (const [platform, dokployPort, help] of [
    ["linux", 3000, "`switchyard up --dokploy-port 3000` opens it and goes on. To close it again afterwards: `docker service update --publish-rm mode=host,target=3000 dokploy`."],
    ["linux", 3300, "`switchyard up --dokploy-port 3300` opens it and goes on. To close it again afterwards: `docker service update --publish-rm mode=host,target=3000 dokploy`."],
    ["docker-desktop", 3000, "Run `switchyard down`, then `switchyard up`."],
  ]) {
    await t.test(`${platform} ${dokployPort}`, { timeout: 10_000 }, async (t) => {
      const { up, state } = setup(t, { platform, ports: [], docker: services, account: { adminEmail: "admin@example.test", adminPassword: "Fixture-1", dokployPort } });
      await assert.rejects(up(), (error) => {
        assert.equal(error.message, `Dokploy's port is closed, and \`switchyard up\` needs it. ${help}`);
        return true;
      });
      assert.equal(state.updates, 0);
    });
  }
});

test("with Dokploy's port closed, `up` goes on when something else answers on it", async (t) => {
  const { up, state } = setup(t, { ports: [], busy: [3000] });
  await assert.rejects(up(), /already has an admin/);
  assert.equal(state.updates, 0);
});

test("without the flag, `up` keeps the port of an existing install", async (t) => {
  const { up, state, port } = setup(t, { ports: [host(3300)], busy: [3300] });
  await assert.rejects(up(), /already has an admin/);
  assert.equal(state.updates, 0);
  assert.equal(port(), 3300);
});

// 0.2.0 only added the new port to the settings. Docker opens the last one.
test("an install that 0.2.0 moved keeps the port that works", async (t) => {
  for (const flags of [{}, { dokployPort: 3300 }]) {
    await t.test(JSON.stringify(flags), async (t) => {
      const { up, state, port } = setup(t, { ports: [host(3000), host(3300)], busy: [3300] });
      await assert.rejects(up(flags), /already has an admin/);
      assert.equal(state.updates, 0);
      assert.equal(port(), 3300);
    });
  }
});

// Docker sorts the ports by number. So a port below 3000 never opened, whatever the config says.
test("an install that 0.2.0 couldn't move keeps the port that works", async (t) => {
  const { up, state, port } = setup(t, { ports: [host(2999), host(3000)], busy: [3000], account: { adminEmail: "admin@example.test", adminPassword: "Fixture-1", dokployPort: 2999 } });
  await assert.rejects(up(), /already has an admin/);
  assert.equal(state.updates, 0);
  assert.equal(port(), 3000);
});

test("a new install says which ports Dokploy's installer needs, and what helps", async (t) => {
  const cases = [
    [{ busy: [3000] }, {}, "but port 3000 is already in use. Stop the program that uses it, then run this again.\nTo start that program again after the install, add `--dokploy-port 3002` to the command."],
    [{ busy: [3000, 3300] }, { dokployPort: 3400 }, "but port 3000 is already in use. Stop the program that uses it, then run this again.\nYou can start that program again after the install."],
    [{ busy: [80, 443] }, {}, "but ports 80 and 443 are already in use. Stop the programs that use them, then run this again.\nTo start those programs again after the install, add `--skip-traefik` to the command. Without Traefik, your apps' links don't work."],
    [{ busy: [80] }, { skipTraefik: true }, "You can start that program again after the install."],
    [{ busy: [80, 443, 3000, 3002] }, {}, "but ports 80, 443, and 3000 are already in use. Stop the programs that use them, then run this again.\nTo start those programs again after the install, add `--dokploy-port 3003 --skip-traefik` to the command."],
  ];
  for (const [options, flags, text] of cases) {
    await t.test(`${JSON.stringify(options)} ${JSON.stringify(flags)}`, async (t) => {
      const { up } = setup(t, options);
      await assert.rejects(up(flags), (error) => {
        assert.ok(error.message.startsWith("Dokploy's installer needs ports 80, 443 and 3000, but "), error.message);
        assert.ok(error.message.includes(text), error.message);
        return true;
      });
    });
  }
});

test("a new install goes on when the ports are free", async (t) => {
  const { up } = setup(t, { launcher: 1 });
  await assert.rejects(up({ dokployPort: 3300 }), /The Dokploy launcher failed/);
});

test("Dokploy and the dashboard never get the same port", async (t) => {
  const cases = [
    ["when another program uses Dokploy's", { platform: "docker-desktop", busy: [3000] }, {}, /Port 3000 for Dokploy is already in use\. Try --dokploy-port 3002\./],
    ["when Dokploy is given the dashboard's", { platform: "docker-desktop" }, { dokployPort: 3001 }, /Port 3001 for the dashboard is already in use\. Try --dashboard-port 3002\./],
    ["when 0.2.0 gave both the same", { ports: [host(3001)], busy: [3001], dashboard: true }, {}, /Port 3001 for the dashboard is already in use\. Try --dashboard-port 3002\./],
  ];
  for (const [when, options, flags, message] of cases) {
    await t.test(when, async (t) => {
      const { up, state } = setup(t, options);
      await assert.rejects(up(flags), message);
      assert.equal(state.updates, 0);
    });
  }
});

test("--email and --password replace the stored ones once Dokploy has accepted them", async (t) => {
  const mine = { email: "me@example.test", password: "My-own-1" };
  await t.test("refused", async (t) => {
    const { up, stored } = setup(t, { ports: [host(3000)], busy: [3000], accepts: "Fixture-1" });
    await assert.rejects(up(mine), /already has an admin/);
    assert.deepEqual([stored().adminEmail, stored().adminPassword], ["admin@example.test", "Fixture-1"]);
  });
  await t.test("accepted, although `up` fails later", async (t) => {
    const { up, stored } = setup(t, { ports: [host(3000)], busy: [3000], accepts: mine.password });
    await assert.rejects(up(mine), (error) => !/already has an admin/.test(error.message));
    assert.deepEqual([stored().adminEmail, stored().adminPassword], [mine.email, mine.password]);
  });
});

test("credential flags never replace the saved pair during rejected registration, even if the admin check is stale", async (t) => {
  for (const flags of [{ email: "me@example.test" }, { password: "Other-1!" }, { email: "me@example.test", password: "Other-1!" }]) {
    await t.test(Object.keys(flags).join(" and "), async (t) => {
      // A legacy password also exercises the automatic strong-password retry.
      const account = { adminEmail: "old@example.test", adminPassword: "old-password" };
      const { up, stored } = setup(t, { ports: [host(3000)], account, newAccount: true });
      const original = globalThis.fetch;
      const observed = [];
      t.mock.method(globalThis, "fetch", async (url, init) => {
        if (url.endsWith("/sign-up/email")) {
          observed.push([stored().adminEmail, stored().adminPassword]);
          return new Response(null, { status: 403 });
        }
        return original(url, init);
      });
      await assert.rejects(up(flags), /didn't create an account/);
      const expected = [account.adminEmail, account.adminPassword];
      assert.deepEqual(observed, flags.password ? [expected] : [expected, expected]);
      assert.deepEqual([stored().adminEmail, stored().adminPassword], expected);
    });
  }
});

test("an empty --email or --password counts as not given", async (t) => {
  const { up, stored } = setup(t, { ports: [host(3000)], busy: [3000], accepts: "Fixture-1" });
  await assert.rejects(up({ email: "", password: "" }), (error) => !/admin/.test(error.message));
  assert.deepEqual([stored().adminEmail, stored().adminPassword], ["admin@example.test", "Fixture-1"]);
});

test("an --email or --password that Dokploy won't accept is refused before a new install", async (t) => {
  const { up, state } = setup(t, {});
  await assert.rejects(up({ password: "sunshine1" }), /Dokploy won't accept this password\. Use at least 8 characters, including a capital letter/);
  await assert.rejects(up({ email: "admin@localhost" }), /Dokploy needs an email address like you@example\.com, not admin@localhost\./);
  assert.deepEqual(state.requests, []);
});

test("an account from before can have a password that Dokploy won't accept any more", async (t) => {
  for (const volume of ["dokploy-postgres", "dokploy-postgres-database"]) {
    await t.test(volume, async (t) => {
      const { up, stored } = setup(t, { volume, accepts: "sunshine1" });
      await assert.rejects(up({ password: "sunshine1" }), (error) => !/password/.test(error.message));
      assert.equal(stored().adminPassword, "sunshine1");
    });
  }
});

/** A terminal that types each answer when its question appears. Returns everything it has shown. */
function terminal(t, answers) {
  const originals = ["stdin", "stdout"].map((name) => [name, Object.getOwnPropertyDescriptor(process, name)]);
  t.after(() => {
    for (const [name, original] of originals) Object.defineProperty(process, name, original);
    syncBuiltinESMExports();
  });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin });
  let shown = "";
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 200, rows: 50 });
  stdout.on("data", (text) => {
    shown += text;
    if (answers.length && shown.includes(answers[0][0])) {
      const [, answer] = answers.shift();
      setImmediate(() => stdin.write(`${answer}\r`));
    }
  });
  for (const [name, value] of Object.entries({ stdin, stdout })) Object.defineProperty(process, name, { value, configurable: true });
  syncBuiltinESMExports();
  return () => shown;
}

test("in a terminal, `up` asks for what it doesn't know, and says which account it means", { timeout: 20_000 }, async (t) => {
  for (const [what, volume, flags, answers, said, notSaid] of [
    ["new install", undefined, { password: "My-own-1" }, [["Admin email", "me@example.test"]], /for your new Dokploy install/, /Admin password/],
    ["earlier install", "dokploy-postgres", {}, [["Admin email", "me@example.test"], ["Admin password", "My-own-1"]], /Enter the admin account that you had/, /generate|new Dokploy/],
  ]) {
    await t.test(what, async (t) => {
      const { up, stored } = setup(t, { launcher: 1, volume, account: {} });
      const shown = terminal(t, answers);
      await assert.rejects(up({ headless: false, ...flags }), /launcher failed/);
      assert.deepEqual([stored().adminEmail, stored().adminPassword], ["me@example.test", "My-own-1"]);
      assert.match(shown(), said);
      assert.doesNotMatch(shown(), notSaid);
    });
  }
});

// The install takes minutes, and nobody may be there to answer a question after it.
test("with Docker off, `up` asks for the account before it installs anything", { timeout: 20_000 }, async (t) => {
  const { getuid } = process;
  process.getuid = () => 0;
  t.after(() => { process.getuid = getuid; });
  const answers = () => [["Admin email", "me@example.test"], ["Admin password", "sunshine1"]]; // An earlier install can have a weak one.
  await t.test("before", async (t) => {
    const { up, stored } = setup(t, { dockerOff: true, launcher: 1, account: {} });
    const shown = terminal(t, answers());
    await assert.rejects(up({ headless: false }), /launcher failed/);
    assert.deepEqual([stored().adminEmail, stored().adminPassword], ["me@example.test", "sunshine1"]);
    assert.match(shown(), /can't see yet whether Dokploy is already installed/);
    assert.doesNotMatch(shown(), /generate/);
  });
  await t.test("and not again after it", async (t) => {
    const { up, stored } = setup(t, { dockerOff: true, newAccount: true, account: {} });
    const shown = terminal(t, answers());
    await assert.rejects(up({ headless: false }));
    assert.match(shown(), /Admin account created: me@example\.test/);
    assert.doesNotMatch(shown(), /Dokploy admin email/);
    assert.ok(isStrongPassword(stored().adminPassword), stored().adminPassword);
    assert.ok(shown().includes(stored().adminPassword), shown());
  });
});

test("in a terminal, `up` says whether a running Dokploy has an account", { timeout: 20_000 }, async (t) => {
  for (const [options, said, notSaid] of [
    [{ newAccount: true }, /has no account yet.*Choose/, /already exists/],
    [{ accepts: "My-own-1" }, /already exists/, /no account yet/],
  ]) {
    await t.test(JSON.stringify(options), async (t) => {
      const { up, stored } = setup(t, { ports: [host(3000)], account: {}, ...options });
      const shown = terminal(t, [["Dokploy admin email", "me@example.test"], ["Dokploy admin password", "My-own-1"]]);
      await assert.rejects(up({ headless: false }));
      assert.deepEqual([stored().adminEmail, stored().adminPassword], ["me@example.test", "My-own-1"]);
      assert.match(shown(), said);
      assert.doesNotMatch(shown(), notSaid);
    });
  }
});

/** Lets `up` get to its end. */
const working = { ports: [host(3000)], busy: [3000], accepts: "Fixture-1" };
const coreId = "a".repeat(64);
const coreNetwork = (id = coreId) => ({ stdout: `${id}|bridge|local|false|false|true\n` });
const network = (args) => args[0] === "network" ? (args[2] === "switchyard-core" ? coreNetwork() : {}) : args[0] === "container" && args[2] === "dokploy-traefik" ? { stdout: "running 0" } : undefined;

test("two-step sign-in leaves the dashboard accessible and reports pending owner access", async (t) => {
  const { up } = setup(t, { ...working, docker: network });
  const shown = terminal(t, []);
  const answer = globalThis.fetch;
  const requests = [];
  t.mock.method(globalThis, "fetch", (url, init) => {
    requests.push(url);
    if (url.endsWith("/sign-in/email")) return Response.json({ twoFactorRedirect: true }, {
      headers: { "set-cookie": "better-auth.two_factor=waiting; Max-Age=600; Path=/" },
    });
    if (url.endsWith("?deep=1")) return Response.json({
      ok: false, dokploy: false, error: "Two-step sign-in is on. Sign in to Switchyard as the owner to restore background access.",
    }, { status: 503 });
    return answer(url, init);
  });
  await up({ httpLogs: false });
  assert.match(shown(), /Finish two-step sign-in/);
  assert.match(shown(), /http:\/\/127\.0\.0\.1:3001\/agent/);
  assert.doesNotMatch(shown(), /Ready|Signed into|two_factor=|waiting;/);
  assert.ok(!requests.some((url) => /sign-up|project\.all/.test(url)));
});

test("recovery reaches the Agent container without configuring ingress, HTTP logs or Compose", async (t) => {
  const before = process.env.SWITCHYARD_RECOVERY;
  t.after(() => { if (before === undefined) delete process.env.SWITCHYARD_RECOVERY; else process.env.SWITCHYARD_RECOVERY = before; });
  process.env.SWITCHYARD_RECOVERY = "1";
  const calls = [];
  const { up, state } = setup(t, { ...working, platform: "docker-desktop", docker: (args) => {
    calls.push(args);
    return services(args) ?? network(args);
  }, account: { adminEmail: "owner@example.test", adminPassword: working.accepts, localIngress: true } });
  const shown = terminal(t, []);
  await up();
  assert.match(shown(), /Recovery mode/);
  assert.ok(calls.some((args) => args[0] === "run" && args.includes("switchyard") && args.includes("SWITCHYARD_RECOVERY=1")));
  assert.ok(!calls.some((args) => args.includes("configure") || args.includes("switchyard-traefik")));
  assert.ok(!state.requests.some((url) => url.endsWith("project.all")));
});

for (const status of ["enabled", "disabled", "failed"]) {
  test(`Colima startup reports the selected engine and ${status} local ingress`, async t => {
    desktopEngine(t, "darwin", colima);
    const { up } = setup(t, {
      ...working, platform: "docker-desktop",
      account: { adminEmail: "admin@example.test", adminPassword: "Fixture-1",
        localIngress: status !== "disabled", localIngressHttpPort: 8866 },
      docker: args => {
        if (args[2] === "dokploy-traefik") return { stdout: "exited 0" };
        if (args[0] === "run" && args.includes("switchyard-traefik") && status === "failed") return { code: 1 };
        return services(args) ?? network(args);
      },
    });
    const shown = terminal(t, []);
    await up({ httpLogs: false });
    assert.match(shown(), /inside the Colima VM/);
    assert.doesNotMatch(shown(), /Docker Desktop|Auto-URL is off|domains will not route/);
    assert.equal(shown().includes("Local app links are off"), status === "disabled");
    assert.equal(shown().includes("Local ingress not started"), status === "failed");
    assert.equal(shown().includes("Open .localhost app links on this computer over HTTP on port 8866"), status === "enabled");
  });
}

test("`up` goes on without HTTP logs when Docker Hub refuses their helper", async (t) => {
  const { up, stored, state } = setup(t, { ...working, docker: (args) => {
    if (args.includes("configure")) return { code: 125, stderr: "docker: Error response from daemon: toomanyrequests: You have reached your pull rate limit.\n" };
    if (args.includes("--name")) state.dashboard = args[args.indexOf("--name") + 1];
    return network(args);
  } });
  const shown = terminal(t, []);
  await up();
  assert.match(shown(), /HTTP logs are off for now, because Docker couldn't start a helper \(node:22-alpine\): Error response from daemon: toomanyrequests/);
  assert.match(shown(), /Ready/);
  assert.equal(state.dashboard, "switchyard");
  assert.deepEqual([stored().httpLogs, stored().httpLogsSource], [true, ""]);
});

test("right after a restart of the server, `up` waits until the dashboard reaches Dokploy", async (t) => {
  for (const [what, errors, seconds, message] of [
    ["Docker's network knows Dokploy's name after some seconds", ["fetch failed", "The operation was aborted due to timeout"], 4],
    ["it never does", Array(99).fill("fetch failed"), 62, /can't talk to Dokploy \(fetch failed\)\.\nThe container could not reach Dokploy/],
    ["waiting doesn't help", Array(99).fill("Dokploy sign-in failed (401)"), 0, /doesn't let the dashboard in/],
  ]) {
    await t.test(what, async (t) => {
      const { up } = setup(t, { ...working, docker: network });
      let now = 0, looks = 0;
      t.mock.method(Date, "now", () => now);
      t.mock.method(globalThis, "setTimeout", (done, ms) => { now += ms; setImmediate(done); }); // Don't wait for real.
      const answer = globalThis.fetch;
      t.mock.method(globalThis, "fetch", (url, init) => url.endsWith("?deep=1") && errors[looks++] ? Response.json({ error: errors[looks - 1] }, { status: 503 }) : answer(url, init));
      const shown = terminal(t, []);
      if (message) await assert.rejects(up({ httpLogs: false }), message);
      else await up({ httpLogs: false });
      assert.equal(/Ready/.test(shown()), !message, shown());
      assert.equal((looks - 1) * 2, seconds);
    });
  }
});

test("`up` says how app links get a private address: Dokploy has to know it too", async (t) => {
  const account = { adminEmail: "admin@example.test", adminPassword: "Fixture-1", hostIp: "35.1.1.1" };
  const { up, stored } = setup(t, { ...working, docker: network, account, hostIp: "10.0.0.4" });
  const shown = terminal(t, []);
  await up({ httpLogs: false });
  assert.equal(stored().hostIp, "35.1.1.1");
  assert.ok(shown().includes("Only the private address 10.0.0.4 was found, so app URLs keep using 35.1.1.1. If that's not right any more, run `switchyard config set hostIp <ip>`. A private address has to be set in Dokploy too: Web Server, Server, Update Server IP."), shown());
});

test("`up` doesn't say Ready while Traefik is down, because no site can be reached then", async (t) => {
  let looks = 0;
  for (const [what, ready, traefik, flags, platform] of [
    ["it runs", true, () => "running 0"],
    ["there is none", false, "none"],
    ["there is none on Windows and a Mac", true, "none", {}, "docker-desktop"],
    ["there is none, and this machine works without it", true, "none", { skipTraefik: true }],
    ["it's a service, as on older installs", true, "service"],
    ["it failed once, long ago", true, () => "running 1"],
    ["it has stopped", false, () => "exited 0"],
    ["Docker starts it again and again", false, () => `running ${++looks}`],
    ["this machine works without it", true, () => "exited 0", { skipTraefik: true }],
  ]) {
    await t.test(what, async (t) => {
      t.mock.method(globalThis, "setTimeout", (done) => setImmediate(done)); // Don't wait for real.
      const { up } = setup(t, { ...working, platform, docker: (args) => {
        if (args[2] !== "dokploy-traefik") return services(args) ?? network(args);
        if (args[0] === "service") return { code: traefik === "service" ? 0 : 1 };
        return typeof traefik === "function" ? { stdout: traefik() } : { code: 1 };
      } });
      const shown = terminal(t, []);
      if (ready) await up({ httpLogs: false, ...flags });
      else await assert.rejects(up({ httpLogs: false, ...flags }), (error) => {
        assert.equal(error.message, `The dashboard works, but your sites can't be reached, because Traefik isn't running.
${traefik === "none" ? "The messages further up say why. When that's fixed, run `switchyard up` again." : "`docker logs dokploy-traefik` says why. When that's fixed, run `docker restart dokploy-traefik`."}
If another program serves your sites, run \`switchyard up --skip-traefik\`. That removes Dokploy's Traefik.`);
        return true;
      });
      assert.equal(/Ready/.test(shown()), ready, shown());
      assert.match(shown(), /Switchyard +http:\/\/127\.0\.0\.1:3001/);
    });
  }
});

test("`up` says when the settings keep the dashboard on an old version", async (t) => {
  const current = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  for (const [imageTag, version, said] of [
    ["0.2.0", "0.2.0", true],
    ["latest", "0.2.0", true], // The image is only downloaded again when another setting changes.
    ["latest", current, false],
    ["latest", "99.0.0", false],
    ["dev", "dev", false],
    ["", current, false],
  ]) {
    await t.test(`imageTag "${imageTag}", running ${version}`, async (t) => {
      const { up } = setup(t, { ...working, version, docker: network, account: { adminEmail: "admin@example.test", adminPassword: "Fixture-1", imageTag } });
      const shown = terminal(t, []);
      await up({ httpLogs: false });
      const text = `The dashboard stays on version 0.2.0, because your settings name its image (imageTag: ${imageTag}). To get version ${current}: \`switchyard config set imageTag ""\`.`;
      assert.equal(shown().includes(text), said, shown());
      assert.equal(shown().includes("The dashboard stays"), said, shown());
    });
  }
});

test("Desktop prepares the bridge before replacing the dashboard, then checks both attachments on every start", async (t) => {
  const cfg = defaultConfig("docker-desktop");
  const calls = [];
  let id;
  let hash = renderContainer({ ...cfg, platform: "linux" }, "1.0.0").hash;
  let connected = "";
  setup(t, { docker: (args) => {
    calls.push(args);
    if (args[0] === "network" && args[2] === "dokploy-network") return { stdout: "overlay" };
    if (args[0] === "network" && args[1] === "create") {
      id = coreId;
      return { stdout: id };
    }
    if (args[0] === "network") return id ? coreNetwork(id) : { code: 1, stderr: "Error response from daemon: network switchyard-core not found" };
    if (args[0] === "inspect") return { stdout: `true|${connected}|${hash}|true|overlay` };
    if (args[0] === "run") {
      hash = args.find((arg) => arg.startsWith("switchyard.config-hash=")).split("=")[1];
      connected = id;
    }
    return {};
  } });
  const ensure = () => ensureSwitchyard(cfg, "1.0.0", () => {});
  assert.equal(await ensure(), "recreated");
  assert.deepEqual(calls[2], ["network", "create", "--driver", "bridge", "--label", "switchyard.managed=true", "switchyard-core"]);
  assert.ok(calls[3].at(-1).includes("switchyard.managed"));
  assert.ok(calls[4].at(-1).includes('.NetworkSettings.Networks "switchyard-core"'));
  assert.equal(await ensure(), "unchanged");
  // Same name, different bridge. A detached endpoint must be repaired too.
  id = "b".repeat(64);
  assert.equal(await ensure(), "recreated");
  connected = "";
  assert.equal(await ensure(), "recreated");
  assert.equal(await ensure(), "unchanged");
  assert.deepEqual(calls.filter((a) => a[0] === "rm"), Array(3).fill(["rm", "-f", "switchyard"]));
  assert.equal(calls.filter((a) => a[1] === "create").length, 1);
  assert.ok(!calls.some((a) => a[0] === "network" && !["inspect", "create"].includes(a[1])));
});

test("the Desktop dashboard never takes over a conflicting network or container", async (t) => {
  for (const [what, result] of [
    ["unmanaged bridge", { stdout: coreId + "|bridge|local|false|false|" }],
    ["internal bridge", { stdout: coreId + "|bridge|local|true|false|true" }],
    ["Swarm network", { stdout: coreId + "|overlay|swarm|false|false|true" }],
    ["configuration only", { stdout: coreId + "|bridge|local|false|true|true" }],
    ["Compose project", { stdout: coreId + "|bridge|local|false|false|true-compose" }],
    ["ambiguous identity", { stdout: coreNetwork().stdout.repeat(2) }],
    ["inspection denied", { code: 1, stderr: "permission denied" }],
    ["unmanaged dashboard", coreNetwork()],
  ]) {
    await t.test(what, async (t) => {
      const calls = [];
      setup(t, { docker: (args) => {
        calls.push(args);
        if (args[0] === "network") return args[2] === "switchyard-core" ? result : { stdout: "overlay" };
        return { stdout: "|existing-app" };
      } });
      await assert.rejects(ensureSwitchyard(defaultConfig("docker-desktop"), "1.0.0", () => {}), /switchyard-core|not managed/);
      assert.ok(calls.every((args) => args.includes("inspect")));
    });
  }
});

for (const [what, ensure, name] of [
  ["dashboard", (cfg, log) => ensureSwitchyard(cfg, "0.3.0", log), "switchyard"],
  ["local ingress", ensureLocalIngress, "switchyard-traefik"],
]) {
  test(`the ${what} is started again when its network was deleted, because nobody reaches it any more`, async (t) => {
    let network = "first";
    let container, format;
    setup(t, { docker: (args) => {
      if (args[0] === "network" && args[2] === "switchyard-core") return coreNetwork();
      if (args[0] === "network") return { stdout: `${network}\n` };
      if (args[0] === "inspect" && args[1] === name) {
        format = args.at(-1);
        const core = name === "switchyard" ? `true|${coreId}|` : "";
        return container ? { stdout: `${core}${container.hash}|true|${container.network}\n` } : { code: 1 };
      }
      if (args.includes("--name")) container = { hash: args.find((arg) => arg.startsWith("switchyard.config-hash=")).split("=")[1], network };
      return { stdout: "" };
    } });
    const results = [];
    for (network of ["first", "first", "second", "second"]) results.push(await ensure(defaultConfig("docker-desktop"), () => {}));
    container.network = ""; // Docker lists no network at all once it's deleted.
    results.push(await ensure(defaultConfig("docker-desktop"), () => {}));
    assert.deepEqual(results, ["created", "unchanged", "recreated", "unchanged", "recreated"]);
    assert.ok(format.endsWith('{{ with index .NetworkSettings.Networks "dokploy-network" }}{{ .NetworkID }}{{ end }}'), format);
  });
}

test("only without --force, a failed launcher is a reason to suggest --force", async (t) => {
  for (const force of [false, true]) {
    await t.test(String(force), async (t) => {
      const { up } = setup(t, { launcher: 1 });
      await assert.rejects(up({ force }), (error) => /launcher failed/.test(error.message) && /up --force/.test(error.message) !== force);
    });
  }
});

test("Ctrl+C in the launcher isn't a failure", async (t) => {
  const { up } = setup(t, { launcher: 130 });
  await assert.rejects(up(), (error) => /^Stopped/.test(error.message) && !/failed|--force|--purge/.test(error.message));
});

test("a port that only root may open isn't in use", () => {
  // Pass linux explicitly. Other tests in this file rewrite process.platform,
  // and node:test runs them in parallel, so reading process.platform here can
  // see Windows or macOS even on the Ubuntu runner.
  assert.equal(listenErrorMeansFree("EACCES", "linux"), true);
  assert.equal(listenErrorMeansFree("EACCES", "win32"), false);
  assert.equal(listenErrorMeansFree("EACCES", "darwin"), false);
});

for (const situation of ["absent", "unmanaged", "stopped", "changed during pull", "backup running", "running"]) {
  test("local proxy refresh respects dashboard ownership and state when " + situation, async t => {
    const id = "c".repeat(64);
    const changes = [];
    setup(t, { docker(args) {
      if (args[0] === "container" && args[1] === "inspect") {
        assert.match(args.at(-1), /switchyard\.managed/);
        if (situation === "absent") return { code: 1 };
        if (situation === "changed during pull" && changes.length) return { stdout: "b".repeat(64) + "|true|true" };
        return { stdout: id + "|" + (situation !== "stopped") + "|" + (situation !== "unmanaged") };
      }
      if (args[0] === "network") return args[2] === "switchyard-core" ? coreNetwork() : { stdout: "net" };
      if (args[0] === "inspect") return { stdout: `true|${coreId}|old|true|net` };
      changes.push(args[0]);
      if (args[0] === "ps") {
        assert.equal(args[1], "--all");
        return { stdout: situation === "backup running" ? "switchyard-backup\tcopy\trunning\t\t\t" : "" };
      }
      if (args[0] === "rm") assert.deepEqual(args, ["rm", "-f", id]);
      return { stdout: "" };
    } });
    const result = ensureSwitchyard(defaultConfig("docker-desktop"), "1", () => {}, { refreshRunningOnly: true });
    if (situation === "backup running") await assert.rejects(result, /backup or restore is unfinished/);
    else assert.equal(await result, situation === "running" ? "recreated" : "unchanged");
    assert.deepEqual(changes, situation === "running" ? ["pull", "ps", "rm", "run"] :
      ["changed during pull", "backup running"].includes(situation) ? ["pull", "ps"] : []);
  });
}
