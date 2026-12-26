import type { ProjectNode } from "./dokploy";

type FavoriteStorage = Pick<Storage, "getItem" | "setItem">;

/** Scope the preference to the same hashed identity as the onboarding card. */
export function projectFavoritesKey(userId: string): string {
  return `switchyard:project-favorites:v1:${userId}`;
}

/** One store per signed-in workspace. Start with server order through hydration. */
export function createProjectFavorites(userId: string | null) {
  const empty = new Set<string>();
  let value = empty;
  const listeners = new Set<() => void>();
  const publish = (next: Set<string>) => {
    value = next;
    listeners.forEach((notify) => notify());
  };
  const sync = (event: StorageEvent) => {
    if (userId && (event.key === null || event.key === projectFavoritesKey(userId))) publish(readProjectFavorites(userId));
  };
  return {
    getServerSnapshot: () => empty,
    getSnapshot: () => value,
    subscribe(notify: () => void) {
      if (!listeners.size) {
        value = readProjectFavorites(userId);
        window.addEventListener("storage", sync);
      }
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
        if (!listeners.size) window.removeEventListener("storage", sync);
      };
    },
    toggle: (id: string) => publish(toggleProjectFavorite(value, id, userId)),
  };
}

export function readProjectFavorites(userId: string | null, storage?: FavoriteStorage): Set<string> {
  if (userId) {
    try {
      const stored: unknown = JSON.parse((storage ?? window.localStorage).getItem(projectFavoritesKey(userId)) ?? "[]");
      if (Array.isArray(stored)) return new Set(stored.filter((id): id is string => typeof id === "string" && id.length > 0));
    } catch {
      // SSR, disabled storage or a malformed preference.
    }
  }
  return new Set();
}

export function toggleProjectFavorite(
  favorites: ReadonlySet<string>,
  projectId: string,
  userId: string | null,
  storage?: FavoriteStorage,
): Set<string> {
  const next = new Set(favorites);
  if (next.has(projectId)) next.delete(projectId);
  else next.add(projectId);
  if (userId) {
    try {
      (storage ?? window.localStorage).setItem(projectFavoritesKey(userId), JSON.stringify([...next]));
    } catch {
      // Keep the preference for this workspace when storage is unavailable.
    }
  }
  return next;
}

/** Never let a stale or forged preference add a project to the live list. */
export function favoritesFirst(projects: readonly ProjectNode[], favorites: ReadonlySet<string>): ProjectNode[] {
  return [...projects].sort((a, b) => Number(favorites.has(b.projectId)) - Number(favorites.has(a.projectId)));
}
