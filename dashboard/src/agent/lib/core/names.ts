/** The last known name of every app and project, so that "deleted" can still say what. */
import "server-only";

interface Known { name: string; project?: string }
const g = globalThis as unknown as { __switchyardNames?: Map<string, Known> };
const names = (g.__switchyardNames ??= new Map());
const LIMIT = 5_000;

export function rememberName(id: string, name: string, project?: string): void {
  if (!id || !name) return;
  names.delete(id);
  names.set(id, { name, ...(project ? { project } : {}) });
  if (names.size > LIMIT) names.delete(names.keys().next().value!);
}

export function nameOf(id: string): Known | undefined {
  return names.get(id);
}

/** Of every app and project that was seen since the start. */
export const knownNames = (): string[] => [...new Set([...names.values()].map(({ name }) => name))];
