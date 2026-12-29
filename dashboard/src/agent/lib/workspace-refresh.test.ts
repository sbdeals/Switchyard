import { beforeEach, describe, expect, it, vi } from "vitest";
import { sourceCount, sourcesUsing } from "@/agent/test-support/source";
import { ProjectsPanel } from "../components/ProjectsPanel";
import { offerWorkspaceRefresh, refreshWorkspace } from "./workspace-refresh";

const effects = vi.hoisted(() => [] as { run: () => void; deps: unknown }[]);
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: (initial: unknown) => [initial, vi.fn()],
  useEffect: (run: () => void, deps: unknown) => { effects.push({ run, deps }); },
}));
vi.mock("@/agent/components/use-work", () => ({ useWork: () => [false, vi.fn()] }));
vi.mock("@/agent/lib/client-actions", () => ({}));
vi.mock("@/agent/components/use-focus-trap", () => ({ useDialogFocus: () => ({ current: null }) }));
vi.mock("@/agent/components/DirtyGuard", () => ({ useGuardedNavigation: () => ({}) }));
vi.mock("@/agent/components/ProjectSettings", () => ({ ProjectSettings: () => null }));
vi.mock("@/agent/components/SharedVariablesPanel", () => ({ SharedVariablesPanel: () => null }));
vi.mock("@/agent/components/EnvironmentCompare", () => ({ EnvironmentCompare: () => null }));
vi.mock("@/agent/components/DuplicateEnvironmentForm", () => ({ DuplicateEnvironmentForm: () => null }));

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

  // Called without it, a lost connection or an ended session takes away the form with all that was typed into it.
  it("calls each action of the server through client-actions.tsx", () => {
    expect(sourcesUsing(/from\s+["'](?:@\/(?:agent\/)?|(?:\.\.\/)+)app\/(?:[\w-]+-)?actions["']/)).toEqual(["agent/lib/client-actions.tsx"]);
  });

  // A click during such a reload can freeze the page, see workspace-refresh.ts.
  it("never reloads the page from Next.js while the workspace is open", () => {
    expect(sourceCount).toBeGreaterThan(200);
    expect(sourcesUsing(/next\/cache/)).toEqual([]);
    // The page says here that Dokploy can't be reached, so there is no workspace.
    expect(sourcesUsing(/router\.refresh\(/)).toEqual(["agent/components/DokployUnavailable.tsx", "agent/components/settings/SettingsPage.tsx"]);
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
