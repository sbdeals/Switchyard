import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// `up --force` runs Dokploy's installer, which makes a new auth secret. People's
// sign-ins and Dokploy's stored variables and passwords depend on the old one.
// The stand-in for Docker runs the script of the service that fetches it.
function server(t) {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-force-up-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dokploy = join(dir, "etc-dokploy");
  mkdirSync(dokploy);
  cpSync(fileURLToPath(new URL("../../scripts", import.meta.url)), join(dir, "scripts"), { recursive: true });
  // These would change this machine, or wait for a real Dokploy.
  for (const name of ["ensure_docker", "wait_dokploy_healthy", "wait_dokploy_http", "converge_traefik_metrics"]) {
    appendFileSync(join(dir, "scripts", "lib.sh"), `\n${name}() { :; }\n`);
  }
  for (const name of ["http-logs.sh", "dokploy-status.sh"]) writeFileSync(join(dir, "scripts", name), "");
  const script = join(dir, "scripts", "dokploy-up.sh");
  const copy = join(dir, "etc-switchyard", "dokploy-auth-secret");
  writeFileSync(script, readFileSync(script, "utf8").replaceAll("/etc/switchyard", dirname(copy))
    .replaceAll("/etc/dokploy", dokploy).replaceAll("/run/secrets/dokploy_auth_secret", join(dir, "secret")));

  const volumes = join(dir, "volumes");
  mkdirSync(join(volumes, "dokploy-postgres"), { recursive: true });
  const running = join(dir, "running"); // Services and containers.
  mkdirSync(running);

  /** Runs `up --force`. Returns what it said, and the secret that the installer made, if it ran. */
  function forceUp({ secret, name = "dokploy_auth_secret", otherNames = [], swarm = "active", task = "Complete 1 second ago", image = true, pulling = image ? ":" : "echo 'no internet' >&2; exit 1", installer = "AUTH_SECRET=$(openssl rand -hex 32)", copying = 'copy "$1"', otherDisk = false, database = "", waiting = ":", removing = ":", force = "1", deployed = false }) {
    const installed = join(dir, "installed");
    rmSync(installed, { force: true });
    writeFileSync(join(dir, "secret"), `${secret}\n`);
    writeFileSync(join(dir, "installer"), `    ${installer}\n    [ ! -d '${running}/dokploy-traefik' ] || exit 1\n    echo "$AUTH_SECRET" > '${installed}'\n`);
    for (const [command, body] of Object.entries({
      id: "echo 0",
      sleep: waiting,
      openssl: "echo a-new-secret",
      curl: `cp '${dir}/installer' "$4"`, // curl -fsSL https://dokploy.com/install.sh -o FILE
      docker: `case "$*" in
  "service inspect dokploy") ${deployed} || [ -e '${installed}' ]; exit ;;
  "info --format {{.Swarm.LocalNodeState}}") echo ${swarm} ;;
  "info --format {{.Swarm.NodeID}}") echo node1 ;;
  "secret ls "*) [ ${swarm} = active ] || { echo "Swarm is encrypted" >&2; exit 1; }; printf '%s\\n' another ${[...otherNames, name].sort().join(" ")} dokploy_postgres_password ;;
  "pull "*) ${pulling} ;;
  "image inspect "*) ${image}; exit ;;
  "volume inspect --format "*" dokploy-postgres")
    case "$4" in *'(not .Options)'*) ${otherDisk} && exit ;; esac
    echo "${volumes}/dokploy-postgres" ;;
  "volume inspect "*) [ -d "${volumes}/$3" ]; exit ;;
  "volume rm "*) rm -r "${volumes}/$3" ;;
  "ps --quiet --filter volume=dokploy-postgres-database") echo ${database} ;;
  "run --rm --network none --entrypoint sh -v dokploy-postgres-database:/from:ro -v dokploy-postgres:/to dokploy/dokploy:v0.32.0 -c "*)
    shift $(($# - 1))
    to='${volumes}/dokploy-postgres'
    mkdir "$to"
    copy() { sh -c "$2 $(echo "$1" | sed "s#/from/#$to-database/#g; s#/to/#$to/#g")"; }
    ${copying}; exit ;;
  "service rm "*|"rm -f "*) ${removing}; rmdir "${running}/$3"; exit ;;
  "service create "*) mkdir "${running}/switchyard-key" || exit 1 ;;
esac
case "$*" in
  "service create "*"--constraint node.id==node1 "*"--secret source=${name},target=dokploy_auth_secret "*"--mount type=bind,source=${dokploy},target=${dokploy} "*)
    while [ "$1" != node ]; do shift; done
    shift; exec '${process.execPath}' "$@" ;;
  "service create "*) echo "unexpected: $*" >&2; exit 1 ;;
  "service ps switchyard-key "*) echo "${task}" ;;
esac`,
    })) writeFileSync(join(dir, command), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const { status, stdout, stderr } = spawnSync("setsid", ["bash", script], { // Ctrl+C reaches a whole group of processes.
      env: { PATH: `${dir}:${process.env.PATH}`, ADVERTISE_ADDR: "192.0.2.1", FORCE: force }, encoding: "utf8", timeout: 30_000,
    });
    assert.deepEqual(readdirSync(dokploy).filter((file) => file.startsWith(".keep-")), [], "The secret is still there.");
    return { status, output: stdout + stderr, secret: existsSync(installed) ? readFileSync(installed, "utf8").trim() : undefined };
  }
  const keys = () => readFileSync(join(dokploy, "encryption.key"), "utf8").split("\n").filter(Boolean);
  return { forceUp, keys, keyFile: join(dokploy, "encryption.key"), copy, volumes, running };
}

const keyOf = (secret) => createHmac("sha256", secret).update("dokploy:db-encryption:v1").digest("hex"); // As Dokploy makes it.
const linux = { skip: process.platform !== "linux" }; // As the script.
const fullDisk = `copy "$1" 'cp() { touch "$3/PG_VERSION" "$3/.hidden"; false; };'`;

for (const name of ["dokploy_auth_secret", "dokploy-auth-secret"]) {
  test(`up --force gives the installer the old secret from ${name}`, linux, (t) => {
    const { forceUp } = server(t);
    const { secret, output } = forceUp({ secret: "the-old-secret", name });
    assert.equal(secret, "the-old-secret", output);
    assert.doesNotMatch(output, /the-old-secret|again/);
  });
}

test("up --force takes the secret that Dokploy uses when there are two", linux, (t) => {
  const { secret, output } = server(t).forceUp({ secret: "the-old-secret", otherNames: ["dokploy-auth-secret"] });
  assert.equal(secret, "the-old-secret", output);
});

test("up --force clears away what a killed run or a lost Swarm left", linux, (t) => {
  const { forceUp, running } = server(t);
  for (const name of ["switchyard-key", "dokploy-traefik"]) mkdirSync(join(running, name));
  const { secret, output } = forceUp({ secret: "the-old-secret" });
  assert.equal(secret, "the-old-secret", output);
  assert.deepEqual(readdirSync(running), []);
});

test("Dokploy's database is found and kept under its older name too", linux, (t) => {
  const { forceUp, volumes } = server(t);
  renameSync(join(volumes, "dokploy-postgres"), join(volumes, "dokploy-postgres-database"));
  writeFileSync(join(volumes, "dokploy-postgres-database", "PG_VERSION"), "16");
  for (const [problem, message] of [
    [{ force: "0" }, /Found Dokploy's data from an earlier install/],
    [{ database: "still-running" }, /still running, so nothing was changed/],
    [{ copying: fullDisk }, /Couldn't copy it, so nothing was changed/],
  ]) {
    const { secret, output } = forceUp({ secret: "the-old-secret", ...problem });
    assert.equal(secret, undefined, output);
    assert.match(output, message);
    assert.deepEqual(readdirSync(volumes, { recursive: true }).filter((file) => file !== "dokploy-postgres"),
      ["dokploy-postgres-database", join("dokploy-postgres-database", "PG_VERSION")]);
  }
  const { secret, output } = forceUp({ secret: "the-old-secret" });
  assert.equal(secret, "the-old-secret", output);
  assert.deepEqual(readdirSync(volumes).sort(), ["dokploy-postgres", "dokploy-postgres-database"]);
  assert.equal(readFileSync(join(volumes, "dokploy-postgres", "PG_VERSION"), "utf8"), "16");
});

test("a copy of Dokploy's database that was cut off is made again, and a complete one stays", linux, (t) => {
  const { forceUp, volumes } = server(t);
  const [old, copy] = ["dokploy-postgres-database", "dokploy-postgres"].map((name) => join(volumes, name));
  renameSync(copy, old);
  writeFileSync(join(old, "PG_VERSION"), "16");
  // After a power cut, the volume can be there without anything that was written to it.
  for (const [copying, left] of [['touch "$to/.copying"; kill -9 $PPID', [".copying"]], ["kill -9 $PPID", []]]) {
    rmSync(copy, { recursive: true, force: true });
    const cutOff = forceUp({ secret: "the-old-secret", copying });
    assert.equal(cutOff.secret, undefined, cutOff.output);
    assert.deepEqual(readdirSync(copy), left);

    const again = forceUp({ secret: "the-old-secret" });
    assert.equal(again.secret, "the-old-secret", again.output);
    assert.deepEqual(readdirSync(copy), ["PG_VERSION"]);
    assert.doesNotMatch(again.output, /older Dokploy/);
  }

  writeFileSync(join(copy, "new-project"), "");
  const next = forceUp({ secret: "the-old-secret" });
  assert.equal(next.secret, "the-old-secret", next.output);
  assert.deepEqual(readdirSync(copy).sort(), ["PG_VERSION", "new-project"]);
  assert.match(next.output, /also the database of an older Dokploy, in the volume dokploy-postgres-database/);
});

test("a database on another disk stays, although it looks empty until a container uses it", linux, (t) => {
  const { forceUp, volumes } = server(t);
  mkdirSync(join(volumes, "dokploy-postgres-database"));
  writeFileSync(join(volumes, "dokploy-postgres-database", "PG_VERSION"), "16");
  const { secret, output } = forceUp({ secret: "the-old-secret", otherDisk: true });
  assert.equal(secret, "the-old-secret", output);
  assert.deepEqual(readdirSync(join(volumes, "dokploy-postgres")), []);
  assert.match(output, /also the database of an older Dokploy/);
});

test("an older database is never copied over one that's there", linux, (t) => {
  const { forceUp, volumes } = server(t);
  const [old, used] = ["dokploy-postgres-database", "dokploy-postgres"].map((name) => join(volumes, name));
  renameSync(used, old);
  writeFileSync(join(old, "PG_VERSION"), "16");
  // Somebody else's installer is faster.
  const { secret, output } = forceUp({ secret: "the-old-secret", copying: 'echo 17 > "$to/PG_VERSION"; copy "$1"' });
  assert.equal(secret, undefined, output);
  assert.match(output, /nothing was changed/);
  assert.equal(readFileSync(join(used, "PG_VERSION"), "utf8"), "17\n");
});

test("a database that was used after a failed or cut-off run stays", linux, (t) => {
  for (const copying of [fullDisk, 'copy "$1"; kill -9 $PPID']) { // The second one is a dropped connection.
    const { forceUp, volumes } = server(t);
    const [old, used] = ["dokploy-postgres-database", "dokploy-postgres"].map((name) => join(volumes, name));
    renameSync(used, old);
    writeFileSync(join(old, "PG_VERSION"), "16");
    const first = forceUp({ secret: "the-old-secret", copying });
    assert.equal(first.secret, undefined, first.output);

    mkdirSync(used, { recursive: true }); // Then Dokploy's own installer makes the volume, or takes it.
    writeFileSync(join(used, "new-project"), "");
    const { secret, output } = forceUp({ secret: "the-old-secret" });
    assert.equal(secret, "the-old-secret", output);
    assert.ok(existsSync(join(used, "new-project")), output);
  }
});

// Docker's commands end by themselves after Ctrl+C, and then bash goes on.
const ctrlC = (code) => `trap 'exit ${code}' INT; kill -INT 0; exit ${code}`;
for (const [moment, problem] of [
  ["Dokploy is downloaded", { pulling: ctrlC(1) }],
  ["an older database is copied", { copying: `copy "$1"; ${ctrlC(0)}` }],
]) {
  test(`Ctrl+C stops up --force while ${moment}`, linux, (t) => {
    const { forceUp, volumes } = server(t);
    renameSync(join(volumes, "dokploy-postgres"), join(volumes, "dokploy-postgres-database"));
    const { status, secret, output } = forceUp({ secret: "the-old-secret", ...problem });
    assert.equal(secret, undefined, output);
    assert.equal(status, 130, output);
  });
}

test("a second Ctrl+C doesn't keep up --force from deleting its copy of the secret", linux, (t) => {
  // The first one arrives while the script waits for the secret, the second one during the clean-up.
  const once = (key) => `[ -e '${key}' ] || { : > '${key}'; ${ctrlC(0)}; }`;
  const { forceUp, volumes } = server(t);
  const second = `[ ! -e '${volumes}/first' ] || ${once(`${volumes}/second`)}`;
  const { status, output } = forceUp({ secret: "the-old-secret", task: "Running", waiting: once(`${volumes}/first`), removing: second });
  assert.ok(existsSync(join(volumes, "second")), output);
  assert.equal(status, 130, output);
});

// The installer first leaves the Swarm, and Docker's secrets go with it.
const cutOff = (end) => `${end}\n    AUTH_SECRET=$(openssl rand -hex 32)`;
for (const [reason, end] of [["an error", "exit 1"], ["Ctrl+C", ctrlC(130)], ["a closed terminal", "kill -HUP 0"]]) {
  test(`up --force still has the old secret after ${reason} in the installer`, linux, (t) => {
    const { forceUp, copy } = server(t);
    const first = forceUp({ secret: "the-old-secret", installer: cutOff(end) });
    assert.equal(first.secret, undefined, first.output);
    assert.equal(statSync(copy).mode & 0o777, 0o600);
    assert.equal(statSync(dirname(copy)).mode & 0o777, 0o700);

    const again = forceUp({ secret: "unused", swarm: "inactive" });
    assert.equal(again.secret, "the-old-secret", again.output);
    assert.equal(again.status, 0, again.output);
    assert.doesNotMatch(first.output + again.output, /the-old-secret|enter them again/);
    assert.ok(!existsSync(copy), again.output);
  });
}

test("up --force takes the secret from Docker when it has one, and not the copy of an earlier run", linux, (t) => {
  const { forceUp, copy } = server(t);
  forceUp({ secret: "the-old-secret", installer: cutOff("exit 1") });
  const { secret, output } = forceUp({ secret: "a-newer-secret" });
  assert.equal(secret, "a-newer-secret", output);
  assert.ok(!existsSync(copy), output);
});

test("up deletes the copy of the secret when Dokploy is there already", linux, (t) => {
  const { forceUp, copy } = server(t);
  forceUp({ secret: "the-old-secret", installer: cutOff("exit 1") });
  assert.ok(existsSync(copy));
  const { status, output } = forceUp({ deployed: true, force: "0" });
  assert.equal(status, 0, output);
  assert.ok(!existsSync(copy), output);
});

test("up --force doesn't start the installer when it can't save a copy of the secret", linux, (t) => {
  const { forceUp, copy } = server(t);
  writeFileSync(dirname(copy), "");
  const { status, secret, output } = forceUp({ secret: "the-old-secret" });
  assert.equal(status, 1, output);
  assert.equal(secret, undefined, output);
  assert.match(output, /Couldn't save a copy of Dokploy's secret/);
});

test("up --force keeps every key when the installer has to make a new secret", linux, (t) => {
  const { forceUp, keys, keyFile } = server(t);
  for (const secret of ["first", "second", "second"]) {
    const result = forceUp({ secret, installer: "AUTH_SECRET=$(openssl rand -base64 32)" });
    assert.equal(result.secret, "a-new-secret", result.output);
    assert.match(result.output, /two-factor sign-in has to be set up again/);
  }
  assert.deepEqual(keys(), [keyOf("first"), keyOf("second")]);
  assert.equal(statSync(keyFile).mode & 0o777, 0o600);
});

test("up --force goes on without the secret when the machine doesn't have it", linux, (t) => {
  for (const problem of [{ swarm: "inactive" }, { name: "other_auth_secret" }]) {
    const { secret, output } = server(t).forceUp({ secret: "unused", ...problem });
    assert.equal(secret, "a-new-secret", output);
    assert.match(output, /enter them again/);
  }
});

for (const [situation, problem, message] of [
  ["Docker can't start the service", { task: "Rejected 1 second ago No such image" }, /No such image/],
  ["the service fails", { task: "Failed 1 second ago task: non-zero exit (1)" }, /non-zero exit/],
  ["the Swarm is locked", { swarm: "locked" }, /Swarm is encrypted/],
  ["Dokploy can't be downloaded", { image: false }, /no internet/],
]) {
  test(`up --force changes nothing when ${situation}`, linux, (t) => {
    const { secret, output } = server(t).forceUp({ secret: "the-old-secret", ...problem });
    assert.equal(secret, undefined, output);
    assert.match(output, message);
    assert.match(output, /nothing was changed/);
  });
}
