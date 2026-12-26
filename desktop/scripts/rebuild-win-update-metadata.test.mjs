import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { rebuildWinUpdateMetadata, updateLatestYml } from "./rebuild-win-update-metadata.mjs";

const scriptPath = fileURLToPath(new URL("./rebuild-win-update-metadata.mjs", import.meta.url));

test("updateLatestYml updates all sha512 and size entries while preserving CRLF", () => {
  const input = [
    "version: 1.1.0",
    "files:",
    "  - url: Switchyard-Setup-1.1.0.exe",
    "    sha512: OLD_SHA==",
    "    size: 123",
    "path: Switchyard-Setup-1.1.0.exe",
    "sha512: OLD_SHA==",
    "releaseDate: '2026-12-26T00:00:00.000Z'",
    "",
  ].join("\r\n");

  const output = updateLatestYml(input, { sha512: "NEW_SHA+/$&==", size: 987654 });
  assert.ok(output.includes("\r\n"));
  assert.equal(output.match(/sha512: NEW_SHA\+\/\$&==\r\n/g)?.length, 2);
  assert.equal(output.match(/    size: 987654\r\n/g)?.length, 1);
  assert.ok(!output.includes("OLD_SHA"));
});

test("updateLatestYml rejects latest.yml without sha512 or size fields", () => {
  assert.throws(() => updateLatestYml("version: 1.1.0\n", { sha512: "abc==", size: 100 }), /missing expected/);
});

test("rebuildWinUpdateMetadata generates a valid gzipped blockmap and updates latest.yml", async () => {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-win-meta-"));
  try {
    const exePath = join(dir, "Switchyard-Setup-1.1.0.exe");
    const blockmapPath = `${exePath}.blockmap`;
    const latestYmlPath = join(dir, "latest.yml");

    // Large enough to exercise multiple Rabin chunks (>= 32 KiB max chunk).
    const payload = randomBytes(128 * 1024 + 321);
    writeFileSync(exePath, payload);
    writeFileSync(
      latestYmlPath,
      [
        "version: 1.1.0",
        "files:",
        "  - url: Switchyard-Setup-1.1.0.exe",
        "    sha512: STALE==",
        "    size: 1",
        "path: Switchyard-Setup-1.1.0.exe",
        "sha512: STALE==",
        "releaseDate: '2026-12-26T00:00:00.000Z'",
        "",
      ].join("\n"),
      "utf8",
    );

    const expectedSha = createHash("sha512").update(payload).digest("base64");
    const result = await rebuildWinUpdateMetadata(exePath, blockmapPath, latestYmlPath);

    assert.equal(result.size, payload.length);
    assert.equal(result.sha512, expectedSha);
    assert.ok(result.blockmapSize > 0);

    const blockmap = JSON.parse(gunzipSync(readFileSync(blockmapPath)).toString("utf8"));
    assert.equal(blockmap.version, "2");
    assert.equal(blockmap.files.length, 1);
    const totalMapped = blockmap.files[0].sizes.reduce((sum, n) => sum + n, 0);
    assert.equal(totalMapped, payload.length);
    assert.equal(blockmap.files[0].checksums.length, blockmap.files[0].sizes.length);

    const updatedYml = readFileSync(latestYmlPath, "utf8");
    assert.ok(updatedYml.includes(`sha512: ${expectedSha}`));
    assert.ok(updatedYml.includes(`size: ${payload.length}`));
    assert.ok(!updatedYml.includes("STALE=="));

    // Also verify CLI entry point works end-to-end as invoked by release.yml.
    const stdout = execFileSync(process.execPath, [scriptPath, exePath, blockmapPath, latestYmlPath], {
      encoding: "utf8",
    });
    assert.match(stdout, new RegExp(`size=${payload.length}`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
