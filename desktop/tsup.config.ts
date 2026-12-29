import { readFileSync } from "node:fs";
import { defineConfig } from "tsup";
import { httpLogsSource, rotationOnlySource } from "../scripts/http-logs-source.mjs";
import { versionDefines } from "./scripts/version-sync.mjs";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
const cliPkg = JSON.parse(readFileSync(new URL("../cli/package.json", import.meta.url), "utf8"));

export default defineConfig({
  // main: Electron main process (bundles ../cli/src core modules directly —
  // the desktop app IS the CLI's docker-desktop path with a GUI on top).
  // preload: contextBridge shim for the status/wizard views.
  entry: { main: "src/main/index.ts", preload: "src/preload.ts" },
  // CJS because sandboxed Electron preloads must be CommonJS; the cli sources
  // bundle fine as CJS (platform/linux.ts is the only import.meta user and the
  // desktop app deliberately never imports it — Windows/macOS only).
  format: "cjs",
  outExtension: () => ({ js: ".cjs" }),
  platform: "node",
  target: "node20",
  clean: true,
  // electron is provided by the runtime; electron-updater ships as a real
  // node_modules dependency so electron-builder packages it conventionally.
  external: ["electron", "electron-updater"],
  // Static renderer assets (HTML/CSS/JS + generated tray/window icons) are
  // copied next to the bundles so dist/ is the complete app payload.
  publicDir: "src/renderer",
  define: {
    __HTTP_LOGS_SCRIPT__: JSON.stringify(httpLogsSource()),
    __HTTP_LOGS_ROTATE_SCRIPT__: JSON.stringify(rotationOnlySource()),
    ...versionDefines(pkg.version, cliPkg.version),
  },
});
