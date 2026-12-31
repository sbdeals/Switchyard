import test from "node:test";
import assert from "node:assert/strict";
import { argsFor, macSHA, names, sums, url, winSHA } from "./raft-voters.mjs";
import { stageScript } from "./raft-stage.mjs";
import { drill } from "./raft-drill.mjs";

test("all listener and advertised addresses are distinct IPv4 loopback endpoints", () => {
  const mesh = "windows=http://127.0.0.1:49701,mac=http://127.0.0.1:49702,vps=http://127.0.0.1:49703";
  const endpoints = new Set();
  for (const name of names) {
    const args = argsFor(name, "sy-ha-abcdef12");
    assert(args.includes("--initial-cluster=" + mesh));
    for (const option of ["--listen-peer-urls", "--initial-advertise-peer-urls", "--listen-client-urls", "--advertise-client-urls"]) {
      const address = url(name, option.includes("client"));
      assert(args.includes(option + "=" + address));
      assert.match(address, /^http:\/\/127\.0\.0\.1:497[01][123]$/);
      endpoints.add(address);
    }
  }
  assert.equal(endpoints.size, 6);
});

test("release archives are pinned before extraction and scripts never start a service", () => {
  for (const sha of [...Object.values(sums), winSHA, macSHA]) assert.match(sha, /^[a-f0-9]{64}$/);
  for (const platform of ["mac", "linux"]) {
    const script = stageScript(platform);
    const archive = Object.keys(sums).find(name => name.includes(platform === "mac" ? "darwin" : "linux"));
    const extract = script.indexOf(platform === "mac" ? "unzip " : "tar -xzf ");
    assert(script.includes("https://github.com/etcd-io/etcd/releases/download/"));
    assert(script.includes(sums.SHA256SUMS));
    assert(script.includes(sums[archive]) && script.indexOf(sums[archive]) < extract);
    assert.doesNotMatch(script, /sudo|systemctl|--listen-|ssh /);
  }
});

test("invalid mode, token, stages or member names cannot select another target", async () => {
  assert.throws(() => stageScript("other"));
  assert.throws(() => argsFor("windows", "sy-ha-12345678;echo"));
  assert.throws(() => argsFor("mac\n", "sy-ha-12345678"));
  await assert.rejects(drill({ mode: "network" }));
  await assert.rejects(drill({ mode: "mesh", token: "sy-ha-12345678", stage: ".", mac: "/tmp" }));
});
