import assert from "node:assert/strict";
import test from "node:test";

import { createDeploymentLogStream, DokployAuthError, ensureDeployDomain } from "../dist/lib.js";

test("build log snapshots emit complete lines once, flush final partial line and strip terminal escapes", () => {
  const output = [];
  const stream = createDeploymentLogStream((line) => output.push(line));
  stream.append("\u001b[32mBuild started\u001b[0m\r\nPartial");
  stream.append("\u001b[32mBuild started\u001b[0m\r\nPartial");
  stream.append("Build started\nPartial line\nDone");
  stream.flush();
  stream.flush();
  assert.deepEqual(output, ["Build started", "Partial line", "Done"]);
});

test("build log tails can roll forward without replaying their shared suffix", () => {
  const output = [];
  const stream = createDeploymentLogStream((line) => output.push(line));
  stream.append("first\nsecond\nthird\n");
  stream.append("second\nthird\nfourth\n");
  stream.append("second\nthird\n"); // stale shorter snapshot
  stream.append("third\nfourth\nfifth\n");
  stream.append("a replacement log\n");
  assert.deepEqual(output, ["first", "second", "third", "fourth", "fifth", "a replacement log"]);
});

test("rotated logs keep lines with matching word suffixes and separate abandoned partial lines", () => {
  const output = [];
  const stream = createDeploymentLogStream((line) => output.push(line));
  stream.append("step one\n");
  stream.append("one\nnew step in progress");
  stream.append("completed\u0007\n");
  assert.deepEqual(output, ["step one", "one", "new step in progress", "completed"]);
});

for (const [env, port] of [
  ["PORT=3000 # Switchyard-provided PORT (managed:3000)", 3000],
  ["export PORT='5006'", 5006],
  ['PORT="8080"', 8080],
  ['PORT="\n5007\n"', 5007],
  ["PORT=3000\nPORT=8000", 8000],
  ["VALUE='secret\nPORT=9000'\nPORT=5006", 5006],
  ["PORT=${{project.PORT}}", 3000],
  ["PORT=65536", 3000],
]) {
  test(`generated URL uses the deployed environment's resolved port ${port}: ${env}`, async () => {
    const calls = [];
    const client = { async request(path, init) {
      calls.push({ path, ...init });
      return path === "domain.generateDomain" ? { domain: "web.203.0.113.10.traefik.me" } : undefined;
    } };
    const domain = await ensureDeployDomain(client, { applicationId: "app", name: "Web", appName: "web-unique" }, env);
    assert.deepEqual(calls, [
      { path: "domain.generateDomain", method: "POST", body: { appName: "web-unique" } },
      { path: "domain.create", method: "POST", body: { applicationId: "app", host: "web.203.0.113.10.traefik.me", port, https: true, certificateType: "none" } },
    ]);
    assert.deepEqual(domain, { host: "web.203.0.113.10.traefik.me", https: true });
  });
}

test("existing public and generated URLs remain untouched on repeat deploys", async () => {
  for (const host of ["web.example.test", "web.203.0.113.10.traefik.me"]) {
    const client = { async request() { assert.fail("Existing routes must not be modified"); } };
    assert.equal(await ensureDeployDomain(client, { applicationId: "app", name: "web", domains: [{ host }] }, "PORT=3000"), undefined);
  }
});

for (const host of ["127.0.0.1", "127.0.0.1.traefik.me", "web.localhost", "web.127.0.0.1.traefik.me", "web.0.0.0.0.traefik.me", "https://web.example.test/path", "web..traefik.me", "web.example.test\nTOKEN=private", { host: 123 }]) {
  test(`rejects unusable generated host ${JSON.stringify(host)}`, async () => {
    const client = { async request(path) { assert.equal(path, "domain.generateDomain"); return host; } };
    assert.equal(await ensureDeployDomain(client, { applicationId: "app", name: "web" }, "PORT=3000"), undefined);
  });
}

test("uses the dashboard sslip.io fallback with a validated configured host IP", async () => {
  const calls = [];
  const client = { async request(path, init) {
    calls.push({ path, ...init });
    if (path === "domain.generateDomain") throw new DokployAuthError("Unavailable", "unreachable");
  } };
  const domain = await ensureDeployDomain(client, { applicationId: "app", name: "My Web!" }, "PORT=5006", "203.0.113.10");
  assert.deepEqual(calls.at(-1), { path: "domain.create", method: "POST", body: {
    applicationId: "app", host: "my-web.203.0.113.10.sslip.io", port: 5006, https: true, certificateType: "letsencrypt",
  } });
  assert.deepEqual(domain, { host: "my-web.203.0.113.10.sslip.io", https: true });
});

test("domain creation with an uncertain outcome is never retried", async () => {
  let creates = 0;
  const client = { async request(path) {
    if (path === "domain.generateDomain") return "web.203.0.113.10.traefik.me";
    creates++;
    throw new Error("request timed out");
  } };
  await assert.rejects(ensureDeployDomain(client, { applicationId: "app", name: "web" }, "PORT=3000"), /timed out/);
  assert.equal(creates, 1);
});
