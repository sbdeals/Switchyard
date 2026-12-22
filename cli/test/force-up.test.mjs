import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// `up --force` runs Dokploy's installer, which replaces the secret that Dokploy's
// stored variables and passwords are encrypted with.
function forceUp(t, keyService) {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-force-up-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(fileURLToPath(new URL("../../scripts", import.meta.url)), join(dir, "scripts"), { recursive: true });
  appendFileSync(join(dir, "scripts", "lib.sh"), "\nensure_docker() { :; }\n"); // It would change this machine's Docker.
  const calls = join(dir, "calls");
  for (const [name, body] of Object.entries({
    id: "echo 0",
    mkdir: ":",
    sleep: ":",
    curl: `echo 'echo installer >> "${calls}"' > "$4"`, // curl -fsSL https://dokploy.com/install.sh -o FILE
    docker: `echo "docker $1 $2 $3" >> "${calls}"
case "$*" in
  "service inspect dokploy") exit 1 ;;
  "service create "*) echo "docker service create $*" | grep -o "name switchyard-key" >> "${calls}" ;;
  "service ps switchyard-key "*) echo "${keyService}" ;;
esac`,
  })) writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const { status, stdout, stderr } = spawnSync("bash", [join(dir, "scripts", "dokploy-up.sh")], {
    env: { PATH: `${dir}:${process.env.PATH}`, ADVERTISE_ADDR: "192.0.2.1", FORCE: "1" }, encoding: "utf8", timeout: 30_000,
  });
  return { status, output: stdout + stderr, calls: existsSync(calls) ? readFileSync(calls, "utf8").split("\n") : [] };
}

const unix = { skip: process.platform === "win32" };

test("up --force keeps Dokploy's encryption key before the installer replaces the secret", unix, (t) => {
  const { output, calls } = forceUp(t, "Complete 1 second ago");
  assert(calls.includes("name switchyard-key"), output);
  assert(calls.indexOf("name switchyard-key") < calls.indexOf("installer"), calls.join("\n"));
});

test("up --force changes nothing when it can't keep the key", unix, (t) => {
  const { status, output, calls } = forceUp(t, "Rejected 1 second ago No such image");
  assert.equal(status, 1);
  assert.match(output, /No such image/);
  assert.match(output, /nothing was changed/);
  assert(!calls.includes("installer"), calls.join("\n"));
});
