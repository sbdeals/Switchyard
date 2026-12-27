import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../scripts/ci/google-access.sh", import.meta.url));
const project = "fixture-project";
const account = `switchyard-test@${project}.iam.gserviceaccount.com`;
const unix = { skip: process.platform === "win32" };

// Record each argument separately so the IAM conditions can be compared verbatim.
function run(t, action, failure = "") {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-google-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = join(dir, "calls");
  writeFileSync(join(dir, "gcloud"), `#!/bin/bash
(IFS=$'\\t'; echo "$*" >> "$CALLS")
case "$*" in
  "projects describe "*) echo 12345 ;;
  "projects remove-iam-policy-binding "*) if [ -n "$FAILURE" ]; then echo "$FAILURE" >&2; exit 1; fi ;;
  "compute instances list "*--uri)
    echo https://compute.googleapis.com/compute/v1/projects/fixture-project/zones/us-east1-b/instances/switchyard-test-123
    echo https://compute.googleapis.com/compute/v1/projects/fixture-project/zones/us-east1-b/instances/switchyard-testing
    echo https://compute.googleapis.com/compute/v1/projects/other/zones/us-east1-b/instances/switchyard-test-123 ;;
esac
`, { mode: 0o700 });
  writeFileSync(join(dir, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const result = spawnSync("bash", [script, project, action], {
    env: { PATH: `${dir}:${process.env.PATH}`, CALLS: calls, TMPDIR: dir, FAILURE: failure },
    stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 10_000,
  });
  assert.ifError(result.error);
  return { ...result, calls: readFileSync(calls, "utf8").trimEnd().split("\n").map((line) => line.split("\t")) };
}

test("Google access pins the owner, repository, workflow and main branch", unix, (t) => {
  const setup = run(t, "setup");
  assert.equal(setup.status, 0, setup.stderr);
  const condition = setup.calls.flat().find((arg) => arg.startsWith("--attribute-condition="));
  assert.equal(condition, "--attribute-condition=assertion.repository_id == '1271961796' && assertion.repository_owner_id == '198242477'" +
    " && assertion.workflow_ref == 'sbdeals/Switchyard/.github/workflows/google-server.yml@refs/heads/main'" +
    " && (assertion.event_name == 'push' || assertion.event_name == 'workflow_dispatch' || assertion.event_name == 'schedule')");
});

test("undo removes exactly the two grants made by setup, including their conditions", unix, (t) => {
  const setup = run(t, "setup");
  const undo = run(t, "undo");
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(undo.status, 0, undo.stderr);
  const grants = setup.calls.filter(([group, verb]) => group === "projects" && verb === "add-iam-policy-binding");
  const removals = undo.calls.filter(([group]) => group === "projects");
  assert.deepEqual(removals, grants.map(([, , ...args]) => ["projects", "remove-iam-policy-binding", ...args]));
  assert.deepEqual(removals.map((args) => args.slice(2, 5)), ["switchyardTestServer", "switchyardTestWait"].map((role) =>
    [project, `--member=serviceAccount:${account}`, `--role=projects/${project}/roles/${role}`]));
  assert.match(removals[0][5], /^--condition=title=switchyard-test-only,expression=/);
  assert.equal(removals[1][5], "--condition=None");
  assert.ok(!undo.calls.flat().includes("--all"));
  assert.deepEqual(undo.calls.filter((args) => args.includes("delete") && args[1] === "instances"),
    [["compute", "instances", "delete", "https://compute.googleapis.com/compute/v1/projects/fixture-project/zones/us-east1-b/instances/switchyard-test-123"]]);
});

test("undo tolerates absent grants but keeps the account available for retry on IAM errors", unix, (t) => {
  assert.equal(run(t, "undo", "Policy binding not found").status, 0);
  const failed = run(t, "undo", "ERROR: permission denied");
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /permission denied/);
  assert.ok(!failed.calls.some((args) => args.includes("delete")));
});
