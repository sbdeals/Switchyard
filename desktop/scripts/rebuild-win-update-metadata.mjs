#!/usr/bin/env node
// Rebuild the NSIS differential-update blockmap and latest.yml hashes after
// post-build code signing (e.g. SignPath) modifies the installer binary.
// Uses app-builder-lib's pure-JS buildBlockMap directly because
// electron-builder 26.x no longer ships node_modules/.bin/app-builder.
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);

export function updateLatestYml(yml, { sha512, size }) {
  if (typeof sha512 !== "string" || !sha512) {
    throw new Error("Expected a non-empty sha512 string");
  }
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new Error(`Expected a positive integer size, got ${size}`);
  }
  let shaCount = 0;
  let sizeCount = 0;
  const updated = yml
    .replace(/^([ \t]*sha512:[ \t]*)[^\r\n]*(\r?)$/gm, (_m, prefix, cr) => {
      shaCount++;
      return `${prefix}${sha512}${cr}`;
    })
    .replace(/^([ \t]*size:[ \t]*)[^\r\n]*(\r?)$/gm, (_m, prefix, cr) => {
      sizeCount++;
      return `${prefix}${size}${cr}`;
    });
  if (shaCount === 0 || sizeCount === 0) {
    throw new Error(`latest.yml missing expected sha512/size fields (sha512=${shaCount}, size=${sizeCount})`);
  }
  return updated;
}

export async function rebuildWinUpdateMetadata(exePath, blockmapPath, latestYmlPath) {
  const { buildBlockMap } = require("app-builder-lib/out/targets/blockmap/blockmap");
  const info = await buildBlockMap(exePath, "gzip", blockmapPath);
  const current = readFileSync(latestYmlPath, "utf8");
  const updated = updateLatestYml(current, info);
  writeFileSync(latestYmlPath, updated, "utf8");
  return {
    size: info.size,
    sha512: info.sha512,
    blockmapSize: statSync(blockmapPath).size,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [exePath, blockmapPath, latestYmlPath] = process.argv.slice(2);
  if (!exePath || !blockmapPath || !latestYmlPath) {
    console.error("Usage: rebuild-win-update-metadata.mjs <installer.exe> <installer.exe.blockmap> <latest.yml>");
    process.exit(1);
  }
  const result = await rebuildWinUpdateMetadata(exePath, blockmapPath, latestYmlPath);
  console.log(`Rebuilt Windows updater metadata: size=${result.size} blockmapSize=${result.blockmapSize} sha512=${result.sha512}`);
}
