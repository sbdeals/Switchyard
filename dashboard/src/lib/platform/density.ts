export type Density = "simple" | "pro";
export const DENSITY_KEY = "switchyard:workspace-density";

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
    if (event.key !== DENSITY_KEY && event.key !== null) return;
    temporary = undefined;
    notify();
  }
  return {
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
