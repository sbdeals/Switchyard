import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

import { sessionPath } from "../dist/lib.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const secrets = {
  adminPassword: "SYNTHETIC_ADMIN_PASSWORD",
  sessionSecret: "SYNTHETIC_SESSION_SECRET",
  storePassword: "SYNTHETIC_STORE_PASSWORD",
};

function tempConfig(t, values = secrets) {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-config-redaction-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "config.json");
  writeFileSync(file, JSON.stringify({ ...values, dashboardPort: 3101 }), "utf8");
  return file;
}

function runConfig(file, ...args) {
  return invokeConfig(file, args);
}

function invokeConfig(file, args, stdin = "ignore", status = 0) {
  // Capture both streams in a file so this also works where pipes are restricted.
  const outputFile = `${file}.output`;
  const fd = openSync(outputFile, "w");
  try {
    const result = spawnSync(process.execPath, [cli, "config", ...args], {
      env: { ...process.env, SWITCHYARD_CONFIG: file, NO_COLOR: "1" },
      stdio: [stdin, fd, fd],
    });
    assert.ifError(result.error);
    const output = stripVTControlCharacters(readFileSync(outputFile, "utf8"));
    assert.equal(result.status, status, output);
    return output;
  } finally {
    closeSync(fd);
  }
}

test("config set accepts a secret from stdin and keeps it out of output and arguments", (t) => {
  const file = tempConfig(t);
  const fixture = "  fixture with spaces  ";
  const input = `${file}.input`;
  writeFileSync(input, `${fixture}\r\n`, { mode: 0o600 });
  const fd = openSync(input, "r");
  try {
    const args = ["set", "adminPassword", "--no-restart"];
    const output = invokeConfig(file, args, fd);
    assert.ok(!output.includes(fixture));
    assert.equal(JSON.parse(readFileSync(file, "utf8")).adminPassword, fixture);
    const empty = invokeConfig(file, args, fd, 1);
    assert.match(empty, /No value supplied/);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).adminPassword, fixture);
  } finally { closeSync(fd); }
});

test("changing dokployUrl cannot forward a saved password to a different server", (t) => {
  const file = tempConfig(t, { ...secrets, dokployUrl: "https://one.example.test" });
  const original = readFileSync(file, "utf8");
  for (const endpoint of ["https://two.example.test", ""]) {
    const output = invokeConfig(file, ["set", "dokployUrl", endpoint], "ignore", 1);
    assert.match(output, /password for the current Dokploy endpoint/);
    assert.ok(!output.includes(secrets.adminPassword));
    assert.equal(readFileSync(file, "utf8"), original);
  }
  runConfig(file, "set", "adminPassword", "", "--no-restart");
  runConfig(file, "set", "dokployUrl", "https://two.example.test");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).dokployUrl, "https://two.example.test");
});

test("editing host settings keeps the session, while rotating or clearing credentials drops it", (t) => {
  const file = tempConfig(t);
  const cache = sessionPath(file);
  writeFileSync(cache, "cached session fixture", { mode: 0o600 });
  runConfig(file, "set", "dashboardPort", "3102", "--no-restart");
  assert.ok(existsSync(cache));
  for (const password of ["rotated fixture", "", ""]) {
    writeFileSync(cache, "cached session fixture", { mode: 0o600 });
    runConfig(file, "set", "adminPassword", password, "--no-restart");
    assert.equal(existsSync(cache), false);
  }
});

test("config list redacts all secrets and leaves ordinary values visible", (t) => {
  const output = runConfig(tempConfig(t), "list");
  for (const [key, value] of Object.entries(secrets)) {
    assert.ok(output.includes(`${key} = ********  (use --show-secrets)`));
    assert.ok(!output.includes(value));
  }
  assert.ok(output.includes("dashboardPort = 3101"));
});

test("the Agent proxy and installer key remain secret and bound to their configured endpoint", (t) => {
  const file = tempConfig(t, { adminEmail: "owner@example.test" });
  for (const [key, value] of [["proxy", "http://me:private@proxy.example.test:3128"], ["dokployKey", "private-key-fixture"]]) {
    const output = runConfig(file, "set", key, value, "--no-restart");
    assert.ok(!output.includes(value));
    assert.ok(!runConfig(file, "list").includes(value));
    assert.equal(JSON.parse(readFileSync(file, "utf8"))[key], value);
  }
  const invalid = invokeConfig(file, ["set", "proxy", "http://me:private@localhost:3128", "--no-restart"], "ignore", 1);
  assert.doesNotMatch(invalid, /private/);
  for (const key of ["dokployUrl", "dokployUrlInContainer"]) {
    const output = invokeConfig(file, ["set", key, "https://other.example.test", "--no-restart"], "ignore", 1);
    assert.match(output, /Clear dokployKey/);
    assert.doesNotMatch(output, /private/);
  }
  runConfig(file, "set", "adminEmail", "another@example.test", "--no-restart");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).dokployKey, "");
});

test("config list --show-secrets returns raw secret values", (t) => {
  const output = runConfig(tempConfig(t), "list", "--show-secrets");
  for (const [key, value] of Object.entries(secrets)) {
    assert.ok(output.includes(`${key} = ${value}`));
  }
});

test("config list leaves empty secrets blank", (t) => {
  const emptySecrets = Object.fromEntries(Object.keys(secrets).map((key) => [key, ""]));
  const output = runConfig(tempConfig(t, emptySecrets), "list");
  for (const key of Object.keys(secrets)) {
    assert.ok(output.split("\n").includes(`${key} = `));
  }
});

for (const [key, value] of Object.entries(secrets)) {
  test(`config set ${key} redacts confirmation and persists the raw value`, (t) => {
    const file = tempConfig(t);
    const updated = `${value}_UPDATED`;
    const output = runConfig(file, "set", key, updated, "--no-restart");
    assert.ok(output.includes(`${key} = ******** (saved to ${file})`));
    assert.ok(!output.includes(updated));
    assert.equal(JSON.parse(readFileSync(file, "utf8"))[key], updated);
  });

  test(`config set ${key} --show-secrets returns the raw value`, (t) => {
    const output = runConfig(tempConfig(t), "set", key, value, "--no-restart", "--show-secrets");
    assert.ok(output.includes(`${key} = ${value} (saved to `));
  });

  test(`config get ${key} returns the raw value without --show-secrets`, (t) => {
    assert.equal(runConfig(tempConfig(t), "get", key), `${value}\n`);
  });
}

test("config set leaves ordinary values visible", (t) => {
  const output = runConfig(tempConfig(t), "set", "dashboardPort", "3201", "--no-restart");
  assert.ok(output.includes("dashboardPort = 3201 (saved to "));
});
