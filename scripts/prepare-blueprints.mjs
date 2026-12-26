// Each package builds independently. Keep the sources inside the dashboard's
// Docker context and stage the same TypeScript for tsc (MCP) and tsup (CLI).
import { copyFileSync, cpSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const lib = fileURLToPath(new URL("../dashboard/src/lib/", import.meta.url));
const target = resolve("src/blueprint");
mkdirSync(target, { recursive: true });
// Both MCP builds use the CLI's pinned HTTPS transport for dashboard reads.
copyFileSync(new URL("../cli/src/core/recovery-transport.ts", import.meta.url), resolve(target, "recovery-transport.ts"));
for (const name of [
  "ai-endpoint.ts", "ai-http.ts", "domain-status-address.ts",
  "app-port-env.ts", "database-reference-variables.ts", "db-connect.ts", "engines.ts",
  "error-redaction.ts", "feature-flags.ts", "image-ref.ts", "js-yaml.d.ts", "log-secret-policy.ts",
  "reference-environment.ts", "service-notes.ts", "shared-variables.ts",
]) {
  copyFileSync(resolve(lib, name), resolve(target, name));
}
cpSync(resolve(lib, "blueprint"), resolve(target, "blueprint"), { recursive: true });
writeFileSync(resolve(target, "index.ts"), 'export * from "./blueprint/index.js";\n');
