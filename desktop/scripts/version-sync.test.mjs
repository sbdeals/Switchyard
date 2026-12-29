import assert from "node:assert/strict";
import test from "node:test";
import { versionDefines } from "./version-sync.mjs";

test("desktop and bundled CLI embed the same stable, beta or development version", () => {
  for (const version of ["1.2.0", "1.2.1-beta.19", "0.0.0-dev"]) {
    assert.deepEqual(versionDefines(version, version), {
      __DESKTOP_VERSION__: JSON.stringify(version),
      __CLI_VERSION__: JSON.stringify(version),
    });
  }
});

test("the desktop build refuses split or missing versions", () => {
  assert.throws(() => versionDefines("1.2.1-beta.18", "1.2.1-beta.16"), /beta\.18.*beta\.16.*must match/);
  assert.throws(() => versionDefines("1.2.0", "1.2.1-beta.1"), /must match/);
  assert.throws(() => versionDefines(undefined, undefined), /must match/);
  assert.throws(() => versionDefines("", ""), /must match/);
});
