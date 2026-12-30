import { readlinkSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { digest, projectPath } from "./journal";

vi.mock("server-only", () => ({}));
// Give every platform the same POSIX paths and aliases so the platform check
// is what prevents a rewrite, even when the runner has no macOS symlinks.
vi.mock("node:path", () => import("node:path/posix"));
vi.mock("node:fs", async original => ({
  ...await original<typeof import("node:fs")>(),
  readlinkSync: vi.fn((root: string) => "private" + root),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it.each([
  ["Darwin", "darwin", "/private"],
  ["Linux", "linux", ""],
  ["Windows", "win32", ""],
])("resolves Wire Bus /var and /tmp paths on %s", (_, platform, prefix) => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
  const id = digest(process.env.DOKPLOY_URL ?? "", "p1");
  for (const root of ["/var", "/tmp"]) {
    expect(projectPath(root + "/wire", "p1")).toBe(`${prefix}${root}/wire/${id}`);
    expect(projectPath(root + "-other", "p1")).toBe(`${root}-other/${id}`);
  }
  if (!prefix) expect(readlinkSync).not.toHaveBeenCalled();
});
