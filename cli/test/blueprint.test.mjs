import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const template = {
  version: 1, name: "Test", description: "Small web application",
  inputs: [
    { key: "COLOR", type: "string", label: "Color", default: "blue" },
    { key: "KEY", type: "secret", label: "Access key", required: true },
  ],
  services: [{
    name: "web", id: "web", port: 80, source: { type: "docker", image: "nginx:alpine" },
    env: { COLOR: "${{input.COLOR}}", TOKEN: "${{input.KEY}}", PASSWORD: "${{secret:16}}" },
  }],
};
const inputs = ["--input", "COLOR=green", "--input", "KEY=do-not-print=34"];

// Drive the packaged bin, including command parsing, config loading and auth.
// Only record assertions about the request body, never the generated values.
const mock = `
  import { appendFileSync } from "node:fs";
  globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname.slice(5);
    const body = init.body && JSON.parse(init.body);
    const record = {
      path, environment: body?.environmentId,
      authenticated: !!init.headers?.Origin && init.headers.Cookie === "session=test",
      resolved: body?.env?.includes("do-not-print=34") && body.env.includes("COLOR=green"),
    };
    appendFileSync("calls", JSON.stringify(record) + "\\n");
    if (path === "auth/sign-in/email") return new Response(null, { headers: { "set-cookie": "session=test" } });
    if (path === "project.all") return Response.json([
      { projectId: "p1", name: "company", environments: [
        { environmentId: "e1", name: "development" },
        { environmentId: "e2", name: "production" },
      ] },
      { projectId: "p2", name: "other", environments: [{
        environmentId: process.env.FAIL_PATH === "duplicate" ? "e2" : "e3", name: "other-env",
        applications: process.env.FAIL_PATH === "existing" ? [{ applicationId: "a1" }] : [],
      }] },
    ]);
    if (path === "application.create" || path === "application.one") {
      return Response.json({
        applicationId: "a1", appName: "web-1", name: "web",
        projectId: process.env.FAIL_PATH === "foreign" ? "p2" : "p1",
      });
    }
    if (path === process.env.FAIL_PATH) return Response.json({ ...body, error: "backend-secret" }, { status: 400 });
    return Response.json({});
  };
`;

function fixture(t, failPath = "") {
  const cwd = mkdtempSync(join(tmpdir(), "blueprint-cli-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const config = join(cwd, "config.json");
  writeFileSync(config, JSON.stringify({ adminEmail: "test@example.test", adminPassword: "config-secret" }));
  writeFileSync(join(cwd, "web.json"), JSON.stringify(template));
  writeFileSync(join(cwd, "bad.yml"), "version: 2\nname: example\ndescription: example\n");
  const read = (file) => readFileSync(join(cwd, file), "utf8");
  const calls = () => existsSync(join(cwd, "calls")) ? read("calls").trim().split("\n").map((line) => JSON.parse(line)) : [];
  const run = (args, code = 0) => {
    const out = openSync(join(cwd, "stdout"), "w");
    const err = openSync(join(cwd, "stderr"), "w");
    try {
      const result = spawnSync(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(mock), cli, "blueprint", ...args], {
        cwd, timeout: 15_000, stdio: ["ignore", out, err],
        env: { ...process.env, SWITCHYARD_CONFIG: config, SWITCHYARD_BLUEPRINT_LLM_URL: "", FAIL_PATH: failPath, NO_COLOR: "1" },
      });
      assert.ifError(result.error);
      const stdout = read("stdout"), stderr = read("stderr");
      assert.doesNotMatch(stdout + stderr, /do-not-print|config-secret|backend-secret/);
      assert.equal(result.status, code, stderr || stdout);
      return args.includes("--json") ? JSON.parse(stdout) : stdout + stderr;
    } finally {
      closeSync(out);
      closeSync(err);
    }
  };
  return { run, read, calls, cwd };
}

test("validate checks the schema independently of required deployment inputs and emits structured errors", (t) => {
  const { run, calls } = fixture(t);
  assert.deepEqual(run(["validate", "web.json", "--json"]), { valid: true, errors: [] });
  const bad = run(["validate", "bad.yml", "--json"], 1);
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.some((issue) => issue.path === "version" && issue.message));
  assert.deepEqual(calls(), []);
});

test("plan accepts repeated inputs and exports reusable YAML or JSON without user values", (t) => {
  const { run, read, calls } = fixture(t);
  const preview = run(["plan", "web.json", ...inputs, "--json", "--out", "web.yml"]);
  assert.equal(preview.plan.readyToDeploy, true);
  assert.equal(preview.plan.resources[0].env.find((v) => v.key === "COLOR").value, "green");
  assert.equal(preview.plan.generatedSecrets[0].preview, "<generated-secret:16>");
  assert.equal(read("web.yml"), preview.yaml);
  assert.doesNotMatch(preview.yaml, /green|do-not-print/);
  const imported = run(["plan", "web.yml", "--out", "copy.json", "--json"]);
  assert.deepEqual(imported.plan.missingInputs, ["KEY"]);
  assert.deepEqual(JSON.parse(read("copy.json")), preview.blueprint);
  assert.match(run(["plan", "web.yml", ...inputs]), /COLOR=green/);
  const text = run(["plan", "web.yml", "--input", "COLOR=\x1b[2Jgreen"]);
  assert.match(text, /COLOR=green/);
  assert.ok(!text.includes("\x1b"));
  assert.deepEqual(calls(), []);
});

test("plan --describe generates a reusable blueprint; source conflicts and malformed inputs fail safely", (t) => {
  const { run, calls } = fixture(t);
  const preview = run(["plan", "--describe", "an API with Postgres and Redis", "--json", "--out", "stack.yaml"]);
  assert.ok(preview.plan.resources.some((resource) => resource.kind === "postgres"));
  assert.ok(run(["validate", "stack.yaml", "--json"]).valid);
  assert.match(run(["plan", "web.json", "--describe", "an API"], 1), /either/);
  assert.match(run(["plan", "--json"], 1).error, /either/);
  assert.match(run(["plan", "web.json", "--input", "do-not-print"], 1), /key=value/);
  assert.deepEqual(calls(), []);
});

test("apply rejects invalid or incomplete files and requires explicit non-interactive confirmation before auth", (t) => {
  const { run, calls } = fixture(t);
  assert.ok(run(["apply", "bad.yml", "--yes", "--json"], 1).errors.length);
  assert.match(run(["apply", "web.json", "--yes"], 1), /KEY/);
  assert.match(run(["apply", "web.json", ...inputs, "--json"], 1).error, /--yes/);
  assert.deepEqual(calls(), []);
});

test("apply fails closed on ambiguous or cross-project targets", (t) => {
  const { run, calls } = fixture(t);
  for (const target of [[], ["--project", "company", "--env", "e3"], ["--project", "unknown"]]) {
    const result = run(["apply", "web.json", ...target, ...inputs, "--yes", "--json"], 1);
    assert.match(result.error, /existing project|existing environment/);
  }
  assert.ok(calls().every(({ path }) => ["auth/sign-in/email", "project.all"].includes(path)));
});

for (const [target, env, deploy] of [
  [["--project", "company", "--env", "development"], "e1", true],
  [["--project", "p1", "--env", "e1"], "e1", false],
  [["--project", "p1"], "e2", false],
]) {
  test(`apply ${target.join(" ")}${deploy ? " --deploy" : ""} provisions the intended target`, (t) => {
    const { run, calls } = fixture(t);
    const result = run(["apply", "web.json", ...target, ...inputs, ...(deploy ? ["--deploy"] : []), "--yes", "--json"]);
    assert.equal(result.ok, true);
    assert.equal(result.created[0].id, "a1");
    const requests = calls().filter(({ path }) => path !== "auth/sign-in/email");
    assert.ok(requests.every((r) => r.authenticated));
    assert.equal(requests.find((r) => r.path === "application.create").environment, env);
    assert.ok(requests.find((r) => r.path === "application.saveEnvironment").resolved);
    assert.equal(requests.some((r) => r.path === "application.deploy"), deploy);
  });
}

test("apply reports a failed step and recovery details, exits nonzero and redacts backend errors", (t) => {
  const { run, calls } = fixture(t, "application.saveEnvironment");
  const result = run(["apply", "web.json", "--project", "p1", ...inputs, "--yes", "--deploy", "--json"], 1);
  assert.equal(result.ok, false);
  assert.ok(result.steps.some((s) => s.status === "failed"));
  assert.ok(result.rollback.length);
  assert.ok(!calls().some((r) => r.path === "application.deploy"));
});

test("rejects duplicate inputs and oversized blueprint files before contacting Dokploy", (t) => {
  const { run, calls, cwd } = fixture(t);
  writeFileSync(join(cwd, "large.yml"), "do-not-print" + "x".repeat(512_000));
  assert.match(run(["plan", "large.yml"], 1), /512,000/);
  assert.match(run(["apply", "web.json", ...inputs, "--input", "KEY=duplicate", "--yes"], 1), /only once/);
  assert.deepEqual(calls(), []);
});

test("apply rejects an environment id duplicated across projects", (t) => {
  const { run, calls } = fixture(t, "duplicate");
  assert.match(run(["apply", "web.json", "--project", "p1", ...inputs, "--yes"], 1), /existing environment/);
  assert.ok(calls().every(({ path }) => ["auth/sign-in/email", "project.all"].includes(path)));
});

for (const reply of ["existing", "foreign"]) {
  test(`apply refuses an unsafe create response (${reply} resource) before configuration`, (t) => {
    const { run, calls } = fixture(t, reply);
    const result = run(["apply", "web.json", "--project", "p1", ...inputs, "--yes", "--deploy", "--json"], 1);
    assert.equal(result.ok, false);
    assert.deepEqual(result.created, []);
    assert.deepEqual(calls().map(({ path }) => path), ["auth/sign-in/email", "project.all", "application.create"]);
  });
}
