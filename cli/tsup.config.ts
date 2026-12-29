import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "esbuild";
import { defineConfig } from "tsup";
import { httpLogsSource, rotationOnlySource } from "../scripts/http-logs-source.mjs";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

export default defineConfig({
  // cli: the bin entry (shebang comes from the source file).
  // lib: pure helpers re-exported for the node:test suite in test/.
  // The Agent bridge is a standalone ES module with no SDK or owner config.
  entry: { cli: "src/cli.ts", lib: "src/lib.ts", "mcp-agent": "../mcp/agent/bridge.mjs" },
  // Keep the SDK and Docker out of ordinary CLI startup. Use esbuild directly
  // so tsup doesn't try to package ssh2's optional platform-specific addon.
  async onSuccess() {
    await build({
      entryPoints: {
        "mcp-server": "../mcp/src/index.ts",
        "mcp-gateway": "../mcp/src/gateway.ts",
        "mcp-connect": "../mcp/src/connect.ts",
      },
      outdir: "dist",
      outExtension: { ".js": ".cjs" },
      nodePaths: [resolve("node_modules")], // CI installs only cli/ dependencies
      // CLI-only builds stage the shared engine under cli/src, never mcp/src.
      plugins: [{
        name: "cli-blueprint",
        setup(context) {
          // Resolve graph sources directly even on a clean CLI-only build.
          context.onResolve({ filter: /^\.\.\/dist\/context\/context-graph\/[\w-]+\.js$/ }, ({ resolveDir, path }) => {
            if (resolveDir === resolve("../mcp/src")) return { path: resolve("../dashboard/src/lib", path.slice("../dist/context/".length, -3) + ".ts") };
          });
          context.onResolve({ filter: /^\.\/blueprint\/[\w/-]+\.js$/ }, ({ resolveDir, path }) => {
            if (resolveDir === resolve("../mcp/src")) return { path: resolve("src", path.slice(0, -3) + ".ts") };
          });
        },
      }],
      platform: "node",
      target: "node20",
      bundle: true,
      external: ["*.node"],
      minify: true,
    });
  },
  format: "esm",
  platform: "node",
  target: "node20",
  splitting: true,
  clean: true,
  // Bundle every dependency into the artifact: `npx switchyard-cli` then
  // installs a package with zero runtime deps, which keeps the one-liner fast.
  noExternal: [/.*/],
  // CJS deps (commander) require() node builtins at runtime; ESM output needs
  // a real `require` in scope. esbuild keeps the entry's shebang above this.
  banner: {
    js: 'import { createRequire as __cr } from "node:module"; const require = /* @__PURE__ */ __cr(import.meta.url);',
  },
  define: {
    __CLI_VERSION__: JSON.stringify(pkg.version),
    __HTTP_LOGS_SCRIPT__: JSON.stringify(httpLogsSource()),
    __HTTP_LOGS_ROTATE_SCRIPT__: JSON.stringify(rotationOnlySource()),
  },
});
