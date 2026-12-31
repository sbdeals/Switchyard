import test from "node:test";
import assert from "node:assert/strict";
import { argsFor, macSHA, names, release, sums, url, winSHA } from "./raft-voters.mjs";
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
    const archive = "etcd-" + release + (platform === "mac" ? "-darwin-arm64.zip" : "-linux-amd64.tar.gz");
    const extract = script.indexOf(platform === "mac" ? "unzip " : "tar -xzf ");
    const downloads = script.split("\n").filter(line => line.startsWith("curl "));
    assert.equal(downloads.length, 2);
    for (const [i, file] of ["SHA256SUMS", archive].entries()) {
      const args = downloads[i].split(/\s+/);
      assert.deepEqual(args.slice(-3, -1), ["-o", file]);
      const target = new URL(args.at(-1));
      const path = "/etcd-io/etcd/releases/download/" + release + "/" + file;
      assert.equal(target.protocol, "https:");
      assert.equal(target.hostname, "github.com");
      assert.equal(target.pathname, path);
      assert.equal(args.at(-1), "https://github.com" + path);
    }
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
