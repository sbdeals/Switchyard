import { lstatSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalExistingDir } from "./storage";

vi.mock("server-only", () => ({}));

const temps: string[] = [];
function temp(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("canonicalExistingDir", () => {
  it("maps an existing volume, including a macOS /var tmpdir alias, to the same inode", () => {
    const created = temp("wire-vol-");
    const canonical = canonicalExistingDir(created);
    expect(canonical).toBe(realpathSync.native(created));
    expect(lstatSync(canonical).ino).toBe(lstatSync(created).ino);
  });

  it("does not follow a directory symlink used as a volume root", () => {
    const root = temp("wire-root-");
    const outside = temp("wire-out-");
    const alias = join(root, "alias");
    symlinkSync(outside, alias);
    expect(lstatSync(canonicalExistingDir(alias)).isSymbolicLink()).toBe(true);
    expect(canonicalExistingDir(join(alias, "nested"))).not.toBe(join(realpathSync.native(outside), "nested"));
  });

  it("does not create a missing leaf", () => {
    const root = temp("wire-missing-");
    const missing = join(root, "wire-bus");
    canonicalExistingDir(missing);
    expect(lstatSync(missing, { throwIfNoEntry: false })).toBeUndefined();
  });
});
