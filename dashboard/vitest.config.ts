import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  esbuild: { jsx: "automatic" },
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    environment: "node",
    env: { SWITCHYARD_DB: ":memory:", SWITCHYARD_NO_IPVS: "0" },
    maxWorkers: 2,
    minWorkers: 1,
    exclude: [...configDefaults.exclude, ".next/**"],
  },
});
