import assert from "node:assert/strict";
import test from "node:test";
import { channelForTag, verifyReleaseAssets } from "./channel.mjs";
import { isNewest } from "./is-newest.mjs";

test("only stable or explicit numbered beta tags can start a release", () => {
  for (const tag of ["v0.0.0", "v1.2.1", "v10.20.30"]) assert.equal(channelForTag(tag), "latest");
  for (const tag of ["v1.2.1-beta.0", "v1.2.1-beta.1", "v10.0.0-beta.12"]) {
    assert.equal(channelForTag(tag), "beta");
    assert.equal(isNewest(tag, ["v0.1.0"]), false);
  }
  for (const tag of [
    "", "1.2.1", "v1.2", "v1.02.1", "v1.2.1-beta", "v1.2.1-beta.01",
    "v1.2.1-beta.-1", "v1.2.1-Beta.1", "v1.2.1-rc.1", "v1.2.1-beta.1+build",
    "v1.2.1+build", "v1.2.1\n", "v1.2.1-beta.1\nchannel=latest",
  ]) assert.throws(() => channelForTag(tag), /Expected/, tag);
});

for (const [tag, feed, wrong] of [
  ["v1.2.1", "latest.yml", ["beta.yml", "beta-mac.yml"]],
  ["v1.2.1-beta.1", "beta.yml", ["latest.yml", "latest-mac.yml", "beta-mac.yml", "Switchyard-Setup-Windows.exe", "Switchyard-Mac-AppleSilicon.dmg"]],
]) {
  test(tag + " needs its versioned installer, blockmap and correct feed", () => {
    const exe = "Switchyard-Setup-" + tag.slice(1) + ".exe";
    const required = [exe, exe + ".blockmap", feed];
    verifyReleaseAssets(tag, required);
    for (const name of required) {
      assert.throws(() => verifyReleaseAssets(tag, required.filter(item => item !== name)), /Missing/);
    }
    for (const name of wrong) assert.throws(() => verifyReleaseAssets(tag, [...required, name]), /Wrong channel/);
  });
}
