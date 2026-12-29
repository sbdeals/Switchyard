export type Density = "simple" | "pro";
export type StartView = "agent" | Density;
export const DENSITY_KEY = "switchyard:workspace-density";
const HOME_KEY = "switchyard:home";

export function viewPath(view: StartView) {
  return view === "agent" ? "/agent" : "/?workspace=1";
}

export function parseDensity(value: unknown): Density {
  return value === "pro" ? "pro" : "simple";
}

// A failed write (quota or a blocked storage getter) must not make the switch
// snap back to an older saved value on the next render.
export function densityStore() {
  let temporary: Density | undefined;
  const subscribers = new Set<() => void>();
  const notify = () => subscribers.forEach((update) => update());
  function storage(event: StorageEvent) {
    if (event.key !== DENSITY_KEY && event.key !== HOME_KEY && event.key !== null) return;
    temporary = undefined;
    notify();
  }
  return {
    // A density saved before the Agent view existed is not a choice of home.
    readView(): StartView {
      try {
        const storage = window.localStorage;
        if (storage.getItem(HOME_KEY) === "workspace") return parseDensity(storage.getItem(DENSITY_KEY));
      } catch { /* A browser without storage opens the default view. */ }
      return "agent";
    },
    saveView(view: StartView): boolean {
      try {
        const storage = window.localStorage;
        if (view !== "agent") storage.setItem(DENSITY_KEY, view);
        storage.setItem(HOME_KEY, view === "agent" ? "agent" : "workspace");
        temporary = undefined;
      } catch {
        return false;
      }
      notify();
      return true;
    },
    read(): Density {
      if (temporary) return temporary;
      try {
        return parseDensity(window.localStorage.getItem(DENSITY_KEY));
      } catch {
        return "simple";
      }
    },
    write(mode: Density) {
      try {
        window.localStorage.setItem(DENSITY_KEY, mode);
        temporary = undefined;
      } catch {
        temporary = mode;
      }
      notify();
    },
    subscribe(update: () => void) {
      if (!subscribers.size) window.addEventListener("storage", storage);
      subscribers.add(update);
      return () => {
        subscribers.delete(update);
        if (!subscribers.size) window.removeEventListener("storage", storage);
      };
    },
  };
}
