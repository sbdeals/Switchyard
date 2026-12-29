// The release workflow, SignPath and the clean Windows installer test must all
// select the same feed. Reject unknown tags before any publishing job starts.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function channelForTag(tag) {
  const match = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(-beta\.(?:0|[1-9]\d*))?$/.exec(tag);
  if (!match || match[0] !== tag) throw new Error("Expected vX.Y.Z or vX.Y.Z-beta.N");
  return match[1] ? "beta" : "latest";
}

export function verifyReleaseAssets(tag, names) {
  const channel = channelForTag(tag);
  const exe = "Switchyard-Setup-" + tag.slice(1) + ".exe";
  const assets = new Set(names);
  for (const required of [exe, exe + ".blockmap", channel + ".yml"]) {
    if (!assets.has(required)) throw new Error("Missing release asset " + required);
  }
  const forbidden = channel === "beta"
    ? ["latest.yml", "latest-mac.yml", "beta-mac.yml", "Switchyard-Setup-Windows.exe", "Switchyard-Mac-AppleSilicon.dmg"]
    : ["beta.yml", "beta-mac.yml"];
  for (const name of forbidden) {
    if (assets.has(name)) throw new Error("Wrong channel for release asset " + name);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [, , tag, flag] = process.argv;
    if (flag === "--verify-assets") verifyReleaseAssets(tag, readFileSync(0, "utf8").split(/\r?\n/));
    else if (!flag) console.log(channelForTag(tag));
    else throw new Error("Unknown release check " + flag);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
