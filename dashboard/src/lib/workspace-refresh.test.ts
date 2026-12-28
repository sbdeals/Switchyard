import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectsPanel } from "../components/ProjectsPanel";
import { offerWorkspaceRefresh, refreshWorkspace } from "./workspace-refresh";

const effects = vi.hoisted(() => [] as { run: () => void; deps: unknown }[]);
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: (initial: unknown) => [initial, vi.fn()],
  useTransition: () => [false, vi.fn()],
  useEffect: (run: () => void, deps: unknown) => { effects.push({ run, deps }); },
}));
vi.mock("@/lib/client-actions", () => ({}));
vi.mock("@/components/use-focus-trap", () => ({ useDialogFocus: () => ({ current: null }) }));
vi.mock("@/components/ProjectSettings", () => ({ ProjectSettings: () => null }));
vi.mock("@/components/SharedVariablesPanel", () => ({ SharedVariablesPanel: () => null }));
vi.mock("@/components/EnvironmentCompare", () => ({ EnvironmentCompare: () => null }));
vi.mock("@/components/DuplicateEnvironmentForm", () => ({ DuplicateEnvironmentForm: () => null }));

const source = fileURLToPath(new URL("..", import.meta.url));

describe("refreshing the open workspace", () => {
  it("asks the workspace that is open now", async () => {
    await expect(refreshWorkspace()).resolves.toBe(false);
    const first = vi.fn(async () => true);
    const second = vi.fn(async () => true);
    const leaveFirst = offerWorkspaceRefresh(first);
    await expect(refreshWorkspace()).resolves.toBe(true);
    expect(first).toHaveBeenCalledExactlyOnceWith(false);
    const leaveSecond = offerWorkspaceRefresh(second);
    leaveFirst();
    await refreshWorkspace({ volumes: true });
    expect(second).toHaveBeenCalledExactlyOnceWith(true);
    leaveSecond();
    await expect(refreshWorkspace()).resolves.toBe(false);
  });

  // A click during such a reload can freeze the page, see workspace-refresh.ts.
  it("never reloads the page from Next.js while the workspace is open", () => {
    const files = readdirSync(source, { recursive: true, encoding: "utf8" })
      .filter((file) => /\.tsx?$/.test(file) && !file.includes(".test."));
    const using = (pattern: RegExp) => files.filter((file) => pattern.test(readFileSync(join(source, file), "utf8")
      .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ""))).map((file) => file.replaceAll("\\", "/")).sort();
    expect(files.length).toBeGreaterThan(200);
    expect(using(/next\/cache/)).toEqual([]);
    // Both dashboards retry while Dokploy is unavailable. OnlyBackups in Agent settings does the same.
    expect(using(/router\.refresh\(/)).toEqual([
      "agent/components/DokployUnavailable.tsx", "agent/components/settings/SettingsPage.tsx", "components/DokployUnavailable.tsx",
    ]);
  });
});

describe("the Projects dialog", () => {
  const refresh = vi.fn(async () => true);
  beforeEach(() => {
    effects.length = 0;
    refresh.mockClear();
  });

  it.each([true, false])("measures the volumes when it opens (open: %s)", (open) => {
    const leave = offerWorkspaceRefresh(refresh);
    ProjectsPanel({ open, onClose: vi.fn(), projects: [], selectedProjectId: null, services: [] });
    const [measure] = effects.filter(({ deps }) => Array.isArray(deps) && deps.length === 1 && deps[0] === open);
    measure.run();
    expect(refresh.mock.calls).toEqual(open ? [[true]] : []);
    leave();
  });
});
