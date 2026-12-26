import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
export const secret = "SYNTHETIC-PRIVATE-VALUE";

// Stop attempted side effects inside the CLI process, even if a caller
// swallows a network or subprocess error.
const guard = `data:text/javascript,${encodeURIComponent(`
  import child from "node:child_process";
  import { Socket } from "node:net";
  import { syncBuiltinESMExports } from "node:module";
  const forbidden = () => process.exit(98);
  for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
    child[name] = forbidden;
  }
  globalThis.fetch = Socket.prototype.connect = forbidden;
  syncBuiltinESMExports();
`)}`;

export function planner(t, command) {
  const root = mkdtempSync(join(dirname(cli), "switchyard-planner-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "work");
  mkdirSync(cwd);
  function run(args, status = 0) {
    // File descriptors keep the tests portable to environments without socket pairs.
    const files = ["stdout", "stderr"].map((name) => join(root, name));
    const output = files.map((file) => openSync(file, "w", 0o600));
    let result;
    try {
      result = spawnSync(process.execPath, ["--import", guard, cli, command, ...args], {
        cwd, stdio: ["ignore", ...output], timeout: 10_000,
        env: { ...process.env, SWITCHYARD_CONFIG: join(cwd, "config.json") },
      });
    } finally {
      output.forEach(closeSync);
    }
    assert.ifError(result.error);
    const [stdout, stderr] = files.map((file) => readFileSync(file, "utf8"));
    assert.ok(![stdout, stderr].some((s) => s.includes(secret)), "CLI leaked fixture data");
    assert.equal(result.status, status, stderr || stdout);
    return { stdout, stderr };
  }
  function json(args, status) {
    const { stdout, stderr } = run([...args, "--json"], status);
    assert.equal(stderr, "");
    const result = JSON.parse(stdout);
    if (status === 1) assert.ok(typeof result.error === "string" && result.error.length > 0);
    return result;
  }
  return { cwd, run, json };
}
