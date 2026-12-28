import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The Agent's components, pages and route handlers live in three separate trees.
const src = fileURLToPath(new URL("../..", import.meta.url));
const files = ["agent", "app/agent", "app/api/agent"].flatMap((tree) =>
  readdirSync(join(src, tree), { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file) && !file.includes(".test."))
    .map((file) => join(tree, file).replaceAll("\\", "/")),
);

export function sourcesUsing(pattern: RegExp): string[] {
  return files.filter((file) => pattern.test(readFileSync(join(src, file), "utf8")
    .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ""))).sort();
}

export const sourceCount = files.length;
