import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8");
const version = JSON.parse(read("cli/package.json")).version;

for (const name of ["cli", "dashboard", "desktop", "mcp", "kits/home-jarvis-bridge", "kits/inbound-doc-tracker"]) {
  test(name + " package and lockfile agree on the release version", () => {
    const pkg = JSON.parse(read(name + "/package.json"));
    const lock = JSON.parse(read(name + "/package-lock.json"));
    assert.equal(pkg.version, version);
    assert.equal(lock.version, version);
    assert.equal(lock.packages[""].version, version);
  });
}

test("the MCP handshake and release notes identify the same release", () => {
  assert.ok(read("mcp/src/server.ts").includes('SERVER_VERSION = "' + version + '"'));
  assert.ok(read("CHANGELOG.md").split(/\r?\n/).includes("## " + version));
});
