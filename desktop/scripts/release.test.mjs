import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import test from "node:test";
import { AppInfo } from "app-builder-lib/out/appInfo.js";
import { Platform } from "app-builder-lib/out/core.js";
import { getPublishConfigs, getAppUpdatePublishConfiguration } from "app-builder-lib/out/publish/PublishManager.js";
import { createUpdateInfoTasks } from "app-builder-lib/out/publish/updateInfoBuilder.js";
import { expandMacro } from "app-builder-lib/out/util/macroExpander.js";
import { load } from "js-yaml";
import { channelForTag } from "../../scripts/release/channel.mjs";

const read = file => readFileSync(new URL(file, import.meta.url), "utf8");
const config = load(read("../electron-builder.yml"));
const { jobs } = load(read("../../.github/workflows/release.yml"));

test("release checks wait for real push CI on a trusted ref at the exact commit", () => {
  assert.match(jobs.check.if, /github\.repository == 'sbdeals\/Switchyard'/);
  assert.ok(jobs.check.if.includes("!github.event.repository.fork"));
  const wait = jobs.tests.steps.find(step => step.run?.includes("guards.mjs test-run")).run;
  assert.ok(wait.includes("event=push&head_sha=$GITHUB_SHA"));
  for (const file of ["ci.yml", "server-test.yml"]) {
    assert.ok(wait.includes(file));
    const workflow = load(read("../../.github/workflows/" + file));
    assert.ok(["main", "beta"].every(branch => workflow.on.push.branches.includes(branch)));
    assert.ok(!workflow.on.push.branches.some(branch => branch.includes("*")));
    assert.deepEqual(workflow.on.push.tags, ["v[0-9]+.[0-9]+.[0-9]+-beta.[0-9]+"]);
    assert.ok(workflow["run-name"].includes("format('Test {0}', github.ref)"));
  }
});

test("registry and installer uploads wait for an unpublished draft", () => {
  assert.ok(jobs.release.needs.includes("tests"));
  assert.ok(jobs.helpers.needs.includes("release"));
  assert.ok(jobs.image.needs.includes("helpers"));
  assert.ok(jobs.npm.needs.includes("image"));
  const draft = jobs.release.steps.find(step => step.id === "draft");
  assert.ok(draft.run.includes("--verify-tag"));
  assert.ok(draft.run.includes("guards.mjs draft find"));
  assert.ok(draft.run.includes("guards.mjs draft created"));
  for (const [job, command] of [
    [jobs.desktop, "npx electron-builder"], [jobs.desktop, "gh release upload"],
    [jobs.publish, "imagetools create"], [jobs.publish, "-F draft=false"],
  ]) {
    const step = job.steps.find(step => step.run?.includes(command));
    const guard = step.run.indexOf('guards.mjs draft "$RELEASE_ID"');
    assert.ok(guard >= 0 && guard < step.run.indexOf(command), command);
  }
  const helper = jobs.helpers.steps.find(step => step.id === "helper");
  assert.ok(helper.env.HELPER_IMAGE.includes("needs.check.outputs[matrix.image]"));
  const args = jobs.image.steps.find(step => step.with?.["build-args"]).with["build-args"];
  for (const name of ["engine", "voice"]) assert.ok(args.includes("needs.check.outputs." + name));
});

test("the release workflow carries the validated channel through signing, installation and publication", () => {
  const channel = "${{ needs.check.outputs.channel }}";
  const prerelease = "${{ needs.check.outputs.channel == 'beta' }}";
  assert.match(jobs.check.steps.find(step => step.id === "version").run, /node scripts\/release\/channel\.mjs/);
  assert.equal(jobs.check.outputs.channel, "${{ steps.version.outputs.channel }}");
  for (const name of ["release", "npm", "desktop", "windows-install", "publish"]) {
    assert.ok(jobs[name].needs.includes("check"), name);
  }
  const draft = jobs.release.steps.find(step => step.run?.includes("gh release create"));
  assert.equal(draft.env.PRERELEASE, prerelease);
  assert.ok(draft.run.includes('--draft --prerelease="$PRERELEASE"'));
  const publishPackage = jobs.npm.steps.find(step => step.run?.includes("npm publish"));
  assert.equal(publishPackage.env.CHANNEL, channel);
  assert.ok(publishPackage.run.includes('--tag "$CHANNEL"'));
  const signing = jobs.desktop.steps.find(step => step.run?.includes("refresh-windows-update.mjs"));
  assert.equal(signing.env.CHANNEL, channel);
  assert.ok(signing.run.includes("release/$CHANNEL.yml"));
  const download = jobs["windows-install"].steps.find(step => step.run?.includes("gh release download"));
  assert.equal(download.env.FEED, channel + ".yml");
  assert.ok(download.run.includes("--pattern $env:FEED"));
  const publish = jobs.publish.steps.find(step => step.env?.MAKE_LATEST);
  assert.equal(publish.env.PRERELEASE, prerelease);
  assert.ok(publish.run.includes('-F prerelease="$PRERELEASE"'));
  assert.ok(jobs.publish.if.includes("needs.windows-install.result == 'success'"));
});

test("the beta matrix is Windows-only and has no stable promotion paths", () => {
  const os = jobs.desktop.strategy.matrix.os;
  assert.ok(os.includes('channel == \'beta\' && \'["windows-latest"]\''));
  assert.ok(os.includes('|| \'["windows-latest","macos-latest"]\''));
  const image = jobs.image.steps.find(step => step.id === "meta");
  assert.equal(image.with.flavor, "latest=false");
  assert.equal(image.with.tags.trim(), "type=semver,pattern={{version}}");
  const steps = jobs.publish.steps;
  assert.ok(steps.find(step => step.id === "locate").run.includes("--verify-assets"));
  const aliases = steps.find(step => step.run?.includes("Switchyard-Setup-$VERSION.exe=Switchyard-Setup-Windows.exe"));
  assert.equal(aliases.if, "needs.check.outputs.channel == 'latest'");
  const promotion = steps.find(step => step.id === "latest");
  assert.equal(promotion.env.CHANNEL, "${{ needs.check.outputs.channel }}");
  assert.match(promotion.run, /if \[\[ "\$CHANNEL" != latest \]\]; then\s+echo "is_newest=false"/);
  assert.equal(steps.find(step => step.run?.includes("imagetools create")).if, "steps.latest.outputs.is_newest == 'true'");
  assert.equal(jobs.winget.if, "needs.publish.outputs.is_newest == 'true'");
});

// Resolve the installed packager's actual GitHub configuration and metadata
// tasks. No installer is built, signed or uploaded by this test.
for (const [version, platform, feed] of [
  ["1.2.1", Platform.WINDOWS, "latest.yml"],
  ["1.2.1-beta.1", Platform.WINDOWS, "beta.yml"],
  ["1.2.1", Platform.MAC, "latest-mac.yml"],
]) {
  test(version + " produces only " + feed, async () => {
    const info = { config, metadata: { ...JSON.parse(read("../package.json")), version } };
    const appInfo = new AppInfo(info);
    const packager = {
      appInfo, config, info, platform,
      platformSpecificBuildOptions: config[platform.buildConfigurationKey],
      expandMacro: (value, arch) => expandMacro(value, arch, appInfo),
      getResource: async () => null,
    };
    const provider = await getAppUpdatePublishConfiguration(packager, null, null, true);
    assert.equal(provider.provider, "github");
    assert.equal(provider.releaseType, "draft");
    assert.equal(provider.channel, channelForTag("v" + version));
    const file = platform === Platform.WINDOWS
      ? expandMacro(config.nsis.artifactName, null, appInfo, { ext: "exe" })
      : "Switchyard-" + version + "-arm64.zip";
    const tasks = await createUpdateInfoTasks({
      packager, file, target: { outDir: "release" }, arch: null,
      updateInfo: { sha512: "fixture", size: 123 },
    }, await getPublishConfigs(packager, null, null, true));
    assert.deepEqual(tasks.map(task => basename(task.file)), [feed]);
    assert.equal(tasks[0].info.version, version);
    if (platform === Platform.WINDOWS) assert.equal(tasks[0].info.path, "Switchyard-Setup-" + version + ".exe");
  });
}
