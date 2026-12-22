import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  appendFileSync(join(dir, "scripts", "lib.sh"), "\nensure_docker() { :; }\n"); // It would change this machine's Docker.
  const script = join(dir, "scripts", "dokploy-up.sh");
  writeFileSync(script, readFileSync(script, "utf8")
    .replaceAll("/etc/dokploy", dokploy).replaceAll("/run/secrets/dokploy_auth_secret", join(dir, "secret")));

  /** Runs `up --force`. Returns what it said, and the secret that the installer made, if it ran. */
  function forceUp({ secret, name = "dokploy_auth_secret", swarm = "active", task = "Complete 1 second ago", image = true, installer = "AUTH_SECRET=$(openssl rand -hex 32)" }) {
    const installed = join(dir, "installed");
    rmSync(installed, { force: true });
    writeFileSync(join(dir, "secret"), `${secret}\n`);
    writeFileSync(join(dir, "installer"), `    ${installer}\n    echo "$AUTH_SECRET" > '${installed}'\n`);
    for (const [command, body] of Object.entries({
      id: "echo 0",
      sleep: ":",
      openssl: "echo a-new-secret",
      curl: `cp '${dir}/installer' "$4"`, // curl -fsSL https://dokploy.com/install.sh -o FILE
      docker: `case "$*" in
  "service inspect dokploy") exit 1 ;;
  "info --format {{.Swarm.LocalNodeState}}") echo ${swarm} ;;
  "info --format {{.Swarm.NodeID}}") echo node1 ;;
  "secret ls "*) [ ${swarm} = active ] || { echo "Swarm is encrypted" >&2; exit 1; }; printf '%s\\n' another ${name} dokploy_postgres_password ;;
  "pull "*|"image inspect "*) ${image ? ":" : "echo 'no internet' >&2; exit 1"} ;;
  "service create "*"--constraint node.id==node1 "*"--secret source=${name},target=dokploy_auth_secret "*"--mount type=bind,source=${dokploy},target=${dokploy} "*)
    while [ "$1" != node ]; do shift; done
    shift; exec '${process.execPath}' "$@" ;;
  "service create "*) echo "unexpected: $*" >&2; exit 1 ;;
  "service ps switchyard-key "*) echo "${task}" ;;
esac`,
    })) writeFileSync(join(dir, command), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const { stdout, stderr } = spawnSync("bash", [script], {
      env: { PATH: `${dir}:${process.env.PATH}`, ADVERTISE_ADDR: "192.0.2.1", FORCE: "1" }, encoding: "utf8", timeout: 30_000,
    });
    assert.deepEqual(readdirSync(dokploy).filter((file) => file !== "encryption.key"), [], "The secret is still there.");
    return { output: stdout + stderr, secret: existsSync(installed) ? readFileSync(installed, "utf8").trim() : undefined };
  }
  const keys = () => readFileSync(join(dokploy, "encryption.key"), "utf8").split("\n").filter(Boolean);
  return { forceUp, keys, keyFile: join(dokploy, "encryption.key") };
}

const keyOf = (secret) => createHmac("sha256", secret).update("dokploy:db-encryption:v1").digest("hex"); // As Dokploy makes it.
const linux = { skip: process.platform !== "linux" }; // As the script.

for (const name of ["dokploy_auth_secret", "dokploy-auth-secret"]) {
  test(`up --force gives the installer the old secret from ${name}`, linux, (t) => {
    const { forceUp } = server(t);
    const { secret, output } = forceUp({ secret: "the-old-secret", name });
    assert.equal(secret, "the-old-secret", output);
    assert.doesNotMatch(output, /the-old-secret|again/);
  });
}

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
