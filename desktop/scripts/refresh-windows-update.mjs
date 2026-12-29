// SignPath changes the installer bytes after packaging. Use the same gzip
// blockmap writer as electron-builder's NSIS target. The old app-builder
// executable is no longer shipped with our pinned version.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildBlockMap } from "app-builder-lib/out/targets/blockmap/blockmap.js";
import { dump, JSON_SCHEMA, load } from "js-yaml";
import { channelForTag } from "../../scripts/release/channel.mjs";

export async function refreshWindowsUpdate(dir, version) {
  const filename = channelForTag("v" + version) + ".yml";
  const manifest = join(dir, filename);
  const feed = load(await readFile(manifest, "utf8"), { schema: JSON_SCHEMA });
  const exe = `Switchyard-Setup-${version}.exe`;
  if (
    !version || feed?.version !== version || feed.path !== exe ||
    !Array.isArray(feed.files) || feed.files.length !== 1 || feed.files[0]?.url !== exe
  ) {
    throw new Error("Expected " + filename + " to describe only " + exe);
  }

  const installer = join(dir, exe);
  const { sha512, size } = await buildBlockMap(installer, "gzip", installer + ".blockmap");
  feed.sha512 = sha512; // Legacy clients read the top-level checksum.
  Object.assign(feed.files[0], { sha512, size });
  await writeFile(manifest, dump(feed, { lineWidth: -1 }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await refreshWindowsUpdate("release", process.argv[2]);
}
