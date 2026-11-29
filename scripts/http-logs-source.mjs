// Embed the audited helper and YAML parser in CLI/desktop builds. Keeping the
// helper self-contained also lets Docker Desktop run it inside the daemon VM.
import { readFileSync } from "node:fs";

export function rotationOnlySource() {
  return readFileSync(new URL("./http-logs-rotate.mjs", import.meta.url), "utf8").trimEnd();
}

export function httpLogsSource() {
  const yaml = readFileSync(new URL("./http-logs-yaml.mjs", import.meta.url));
  const source = readFileSync(new URL("./http-logs.mjs", import.meta.url), "utf8");
  const declaration = 'import { load } from "./http-logs-yaml.mjs";';
  if (!source.includes(declaration)) throw new Error("HTTP logs helper import changed; update its bundler.");
  return source.replace(declaration, `const { load } = await import("data:text/javascript;base64,${yaml.toString("base64")}");`).trimEnd();
}
