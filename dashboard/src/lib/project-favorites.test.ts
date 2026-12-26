import { describe, expect, it, vi } from "vitest";
import { createProjectFavorites, favoritesFirst, projectFavoritesKey, readProjectFavorites, toggleProjectFavorite } from "./project-favorites";

describe("project favorites", () => {
  it("hydrates from the server order, then tracks local and cross-tab changes until unmount", () => {
    const browser = new EventTarget();
    let raw = '["a"]';
    const localStorage = { getItem: () => raw, setItem: (_key: string, value: string) => { raw = value; } };
    vi.stubGlobal("window", Object.assign(browser, { localStorage }));
    try {
      const store = createProjectFavorites("account");
      expect(store.getSnapshot()).toBe(store.getServerSnapshot());
      const notify = vi.fn();
      const unsubscribe = store.subscribe(notify);
      expect(store.getSnapshot()).toEqual(new Set(["a"]));
      expect(store.getServerSnapshot().size).toBe(0);
      store.toggle("b");
      expect(store.getSnapshot()).toEqual(new Set(["a", "b"]));
      expect(notify).toHaveBeenCalledOnce();
      const sync = () => browser.dispatchEvent(Object.assign(new Event("storage"), { key: projectFavoritesKey("account") }));
      raw = '["c"]';
      sync();
      expect(store.getSnapshot()).toEqual(new Set(["c"]));
      unsubscribe();
      sync();
      expect(notify).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("persists only ids per user and toggles without mutating state", () => {
    const values = new Map<string, string>();
    const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
    const saved = toggleProjectFavorite(new Set(), "p", "account", storage);
    expect(readProjectFavorites("account", storage)).toEqual(saved);
    expect(values.get(projectFavoritesKey("account"))).toBe('["p"]');
    expect(readProjectFavorites("other", storage).size).toBe(0);
    expect(toggleProjectFavorite(saved, "p", "account", storage).size).toBe(0);
    expect(saved.has("p")).toBe(true);
    expect(readProjectFavorites("account", storage).size).toBe(0);
    toggleProjectFavorite(saved, "q", null, storage);
    expect(values.size).toBe(1);
  });

  it("filters malformed preferences and preserves local interaction when storage is unavailable", () => {
    const storage = { getItem: () => "bad json", setItem: () => { throw Error("blocked"); } };
    expect(readProjectFavorites("a", storage).size).toBe(0);
    expect(toggleProjectFavorite(new Set(), "p", "a", storage)).toEqual(new Set(["p"]));
    storage.getItem = () => '[null, 1, "p", true, "p", "", {}, "q"]';
    expect(readProjectFavorites("a", storage)).toEqual(new Set(["p", "q"]));
  });

  it("pins known favorites and keeps the workspace snapshot in its original order", () => {
    const projects = ["a", "b", "c", "d"].map(projectId => ({ projectId, name: projectId, environments: [] }));
    const sorted = favoritesFirst(projects, new Set(["c", "missing", "b"]));
    expect(sorted.map(p => p.projectId)).toEqual(["b", "c", "a", "d"]);
    expect(projects.map(p => p.projectId)).toEqual(["a", "b", "c", "d"]);
  });
});
