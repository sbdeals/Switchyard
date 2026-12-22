import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { defaultConfig, refreshHostIp, renderContainer, setHostIp } from "../dist/lib.js";

test("each automatic refresh updates a changed IP and only changes the container hash once", async () => {
  const config = { ...defaultConfig("linux"), hostIp: "203.0.113.10" };
  const originalHash = renderContainer(config, "1.0.0").hash;
  let calls = 0;
  const detect = async () => { calls++; return "203.0.113.20"; };
  assert.deepEqual(await refreshHostIp(config, detect), {
    previousIp: "203.0.113.10", currentIp: "203.0.113.20", changed: true, detectionFailed: false,
  });
  const updatedHash = renderContainer(config, "1.0.0").hash;
  assert.notEqual(updatedHash, originalHash);
  assert.equal(config.hostIpSource, "auto");
  assert.equal((await refreshHostIp(config, detect)).changed, false);
  assert.equal(renderContainer(config, "1.0.0").hash, updatedHash);
  assert.equal(calls, 2);
});

test("legacy cached Linux IPs refresh instead of silently becoming explicit overrides", async () => {
  const config = { ...defaultConfig("linux"), hostIp: "203.0.113.10" };
  delete config.hostIpSource;
  assert.equal((await refreshHostIp(config, async () => "203.0.113.20")).changed, true);
  assert.equal(config.hostIp, "203.0.113.20");
  assert.equal(config.hostIpSource, "auto");
});

// Behind a router, or after one slow answer from the provider, `up` only finds the server's private address.
test("a private address never replaces a public one", async () => {
  for (const found of ["10.0.0.5", "172.16.0.1", "172.31.255.254", "192.168.1.20", "100.64.0.1", "100.127.255.254", "169.254.1.1", "127.0.0.1"]) {
    const config = { ...defaultConfig("linux"), hostIp: "198.51.100.7" };
    const hash = renderContainer(config, "1.0.0").hash;
    assert.deepEqual(await refreshHostIp(config, async () => found), {
      previousIp: "198.51.100.7", currentIp: "198.51.100.7", changed: false, detectionFailed: false, ignoredIp: found,
    });
    assert.equal(config.hostIp, "198.51.100.7");
    assert.equal(config.hostIpSource, "auto");
    assert.equal(renderContainer(config, "1.0.0").hash, hash);
  }
});

test("every other change of the address is taken over", async () => {
  for (const [stored, found] of [
    ["", "10.0.0.5"], ["10.0.0.5", "10.0.0.6"], ["192.168.1.20", "198.51.100.7"], ["198.51.100.7", "203.0.113.20"],
    // Next to the private ranges.
    ...["9.255.255.255", "11.0.0.1", "100.63.255.255", "100.128.0.1", "169.253.0.1", "172.15.255.255", "172.32.0.1", "192.167.1.1", "128.0.0.1"]
      .map((address) => ["198.51.100.7", address]),
  ]) {
    const config = { ...defaultConfig("linux"), hostIp: stored };
    assert.deepEqual(await refreshHostIp(config, async () => found), {
      previousIp: stored, currentIp: found, changed: true, detectionFailed: false,
    });
    assert.equal(config.hostIp, found);
  }
});

test("an explicit flag/config value bypasses all detection, and clearing it resumes detection", async () => {
  const config = { ...defaultConfig("linux"), hostIp: "203.0.113.10" };
  setHostIp(config, "203.0.113.30");
  assert.equal(config.hostIpSource, "explicit");
  let called = false;
  const detect = async () => { called = true; return "203.0.113.20"; };
  assert.equal((await refreshHostIp(config, detect)).changed, false);
  assert.equal(config.hostIp, "203.0.113.30");
  assert.equal(called, false);
  setHostIp(config, "");
  assert.equal(config.hostIpSource, "auto");
  await refreshHostIp(config, detect);
  assert.equal(config.hostIp, "203.0.113.20");
  assert.equal(called, true);
});

test("source bookkeeping alone never recreates the dashboard", () => {
  const config = { ...defaultConfig("linux"), hostIp: "203.0.113.10" };
  const hash = renderContainer(config, "1.0.0").hash;
  setHostIp(config, config.hostIp);
  assert.equal(renderContainer(config, "1.0.0").hash, hash);
});

test("failed or malformed detection keeps the last IP and hash", async () => {
  for (const detect of [
    async () => "",
    async () => "not-an-ip",
    async () => "999.1.2.3",
    async () => "2001:db8::1",
    async () => { throw new Error("network not ready"); },
  ]) {
    const config = { ...defaultConfig("linux"), hostIp: "203.0.113.10" };
    const hash = renderContainer(config, "1.0.0").hash;
    const result = await refreshHostIp(config, detect);
    assert.equal(result.detectionFailed, true);
    assert.equal(result.changed, false);
    assert.equal(config.hostIp, "203.0.113.10");
    assert.equal(renderContainer(config, "1.0.0").hash, hash);
  }
});

test("Docker Desktop never queries cloud metadata", async () => {
  const config = defaultConfig("docker-desktop");
  assert.equal((await refreshHostIp(config, async () => assert.fail("unexpected detection"))).changed, false);
  assert.equal(config.hostIp, "");
});

test("explicit host IPs reject malformed addresses before mutating config", () => {
  const config = defaultConfig("linux");
  for (const value of ["999.1.2.3", "203.0.113.01", "example.com", "1.2.3.4\n", "2001:db8::1"]) {
    assert.throws(() => setHostIp(config, value), /IPv4/);
    assert.equal(config.hostIp, "");
    assert.equal(config.hostIpSource, "auto");
  }
});

const SCRIPT = fileURLToPath(new URL("../../scripts/host-ip.sh", import.meta.url));
const needsBash = { skip: process.platform === "win32" };
const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

test("CLI host IP config writes pin overrides, clear to auto, and reject invalid input before Docker", async () => {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-host-ip-config-"));
  const file = join(dir, "config.json");
  const calls = join(dir, "subprocess-calls");
  const stub = `
    import childProcess from "node:child_process";
    import { writeFileSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    childProcess.spawn = () => {
      writeFileSync(${JSON.stringify(calls)}, "called");
      throw new Error("Unexpected subprocess during config validation");
    };
    syncBuiltinESMExports();
  `;
  const run = (args) => promisify(execFile)(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(stub)}`, CLI, ...args], {
    env: { ...process.env, SWITCHYARD_CONFIG: file, NO_COLOR: "1" },
    timeout: 10_000,
  });
  try {
    await run(["config", "set", "hostIp", "203.0.113.30", "--no-restart"]);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).hostIpSource, "explicit");
    assert.equal(JSON.parse(readFileSync(file, "utf8")).hostIp, "203.0.113.30");
    await run(["config", "set", "hostIp", "", "--no-restart"]);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).hostIpSource, "auto");
    assert.equal(JSON.parse(readFileSync(file, "utf8")).hostIp, "");
    const original = readFileSync(file, "utf8");
    for (const args of [
      ["up", "--headless", "--host-ip", "not-an-ip"],
      ["config", "set", "hostIp", "999.2.3.4", "--no-restart"],
      ["config", "set", "hostIpSource", "unknown", "--no-restart"],
    ]) {
      await assert.rejects(run(args), (error) => {
        assert.equal(error.code, 1);
        return true;
      });
      assert.equal(readFileSync(file, "utf8"), original);
    }
    assert.equal(existsSync(calls), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Stub every possible metadata and interface read; never use a real network. */
async function detectWithStubs(values = {}) {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-host-ip-"));
  const calls = join(dir, "curl-calls");
  writeFileSync(calls, "");
  writeFileSync(join(dir, "curl"), `#!/bin/bash
printf '%s\\n' "$*" >> "$HOST_IP_TEST_CALLS"
case "$*" in
  *computeMetadata*) result="$HOST_IP_TEST_GCP" ;;
  *latest/api/token*) result="$HOST_IP_TEST_AWS_TOKEN" ;;
  *latest/meta-data/public-ipv4*) result="$HOST_IP_TEST_AWS" ;;
  *metadata/instance/network*) result="$HOST_IP_TEST_AZURE" ;;
  *) exit 1 ;;
esac
[ -n "$result" ] || exit 28
printf '%s' "$result"
`, { mode: 0o755 });
  writeFileSync(join(dir, "ip"), "#!/bin/bash\nprintf '%s\\n' \"$HOST_IP_TEST_INTERFACES\"\n", { mode: 0o755 });
  try {
    const result = await promisify(execFile)("bash", [SCRIPT], {
      encoding: "utf8",
      timeout: 5_000,
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        ADVERTISE_ADDR: "",
        SWITCHYARD_ENV_FILE: "",
        HOST_IP_TEST_CALLS: calls,
        HOST_IP_TEST_GCP: "",
        HOST_IP_TEST_AWS_TOKEN: "",
        HOST_IP_TEST_AWS: "",
        HOST_IP_TEST_AZURE: "",
        HOST_IP_TEST_INTERFACES: "2: eth0    inet 10.0.0.7/24 scope global eth0",
        ...values,
      },
    });
    const requests = readFileSync(calls, "utf8").trim().split("\n").filter(Boolean);
    for (const request of requests) {
      assert.match(request, /--noproxy \*/);
      assert.match(request, /--connect-timeout 1 --max-time 1/);
      assert.match(request, /--fail --silent/);
      assert.ok(!request.includes("--location"));
    }
    return { ip: result.stdout.trim(), requests };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("GCP metadata public IP wins over the local interface address", needsBash, async () => {
  const { ip, requests } = await detectWithStubs({ HOST_IP_TEST_GCP: "203.0.113.10" });
  assert.equal(ip, "203.0.113.10");
  assert.equal(requests.length, 1);
  assert.match(requests[0], /Metadata-Flavor: Google/);
  assert.match(requests[0], /network-interfaces\/0\/access-configs\/0\/external-ip/);
});

test("AWS fallback gets an IMDSv2 token and uses it for the public IP", needsBash, async () => {
  const { ip, requests } = await detectWithStubs({ HOST_IP_TEST_AWS_TOKEN: "test-token", HOST_IP_TEST_AWS: "203.0.113.20" });
  assert.equal(ip, "203.0.113.20");
  assert.equal(requests.length, 3);
  assert.match(requests[1], /-X PUT -H X-aws-ec2-metadata-token-ttl-seconds: 60/);
  assert.match(requests[2], /X-aws-ec2-metadata-token: test-token/);
});

test("Azure fallback asks for the text public IP after unavailable GCP/AWS metadata", needsBash, async () => {
  const { ip, requests } = await detectWithStubs({ HOST_IP_TEST_AZURE: "203.0.113.30" });
  assert.equal(ip, "203.0.113.30");
  assert.equal(requests.length, 3);
  assert.ok(!requests.some((request) => request.includes("latest/meta-data/public-ipv4")));
  assert.match(requests[2], /Metadata: true/);
  assert.match(requests[2], /publicIpAddress\?api-version=2021-02-01&format=text/);
});

test("metadata timeouts or invalid responses fall back to the existing interface detector", needsBash, async () => {
  assert.equal((await detectWithStubs()).ip, "10.0.0.7");
  assert.equal((await detectWithStubs({ HOST_IP_TEST_GCP: "999.2.3.4", HOST_IP_TEST_AWS_TOKEN: "bad\ntoken", HOST_IP_TEST_AZURE: "<html>error</html>" })).ip, "10.0.0.7");
});

test("explicit ADVERTISE_ADDR retains priority over cloud metadata", needsBash, async () => {
  const { ip, requests } = await detectWithStubs({ ADVERTISE_ADDR: "203.0.113.40", HOST_IP_TEST_GCP: "203.0.113.10" });
  assert.equal(ip, "203.0.113.40");
  assert.equal(requests.length, 0);
});

test("Docker's own networks are never taken for the server's address", needsBash, async () => {
  const { ip } = await detectWithStubs({
    HOST_IP_TEST_INTERFACES: [
      "3: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0",
      "4: docker_gwbridge    inet 172.18.0.1/16 brd 172.18.255.255 scope global docker_gwbridge",
      "5: br-fdbfbb680634    inet 172.20.0.1/16 brd 172.20.255.255 scope global br-fdbfbb680634",
      "9: veth0095da8    inet 169.254.7.7/16 scope global veth0095da8",
      "11: br-lan    inet 192.168.1.20/24 brd 192.168.1.255 scope global br-lan",
    ].join("\n"),
  });
  assert.equal(ip, "192.168.1.20");
});

// People name them after a VLAN. Docker's have exactly 12 characters after "br-".
test("a server's own bridge isn't taken for one of Docker's", needsBash, async () => {
  for (const name of ["br-10", "br-0", "br-100", "br-ad", "br-fdbfbb68063"]) {
    const { ip } = await detectWithStubs({
      HOST_IP_TEST_INTERFACES: [
        "5: br-fdbfbb680634    inet 172.20.0.1/16 brd 172.20.255.255 scope global br-fdbfbb680634",
        `11: ${name}    inet 192.168.10.5/24 brd 192.168.10.255 scope global ${name}`,
      ].join("\n"),
    });
    assert.equal(ip, "192.168.10.5", name);
  }
});
