/**
 * Which variables hold what the owner typed: on a card for secrets, or in the Variables tab.
 * Their values are covered in everything that an AI reads, whatever they look like. Only the names
 * are kept here, never a value.
 */
import "server-only";
import { one, run } from "../core/db";
import { parseEnvironment } from "../validation";
import type { Variable } from "./cover";

type Origin = NonNullable<Variable["origin"]>;
/** Beside the settings, by the id of an app, an environment or a project. */
const KEY = "variables.typed";
type Names = Record<string, Record<Origin, string[]>>;

/** As it is stored, to see whether something was added. */
export const typedNames = (): string => one<{ value: string }>("SELECT value FROM settings WHERE key = ?", KEY)?.value ?? "{}";

export function rememberTyped(place: string, names: readonly string[], origin: Origin): void {
  if (!names.length) return;
  const all = JSON.parse(typedNames()) as Names;
  const { secret = [], typed = [] } = all[place] ?? {};
  // Once a secret, always a secret: the next value may be typed in the Variables tab.
  const secrets = origin === "secret" ? [...new Set([...secret, ...names])] : secret;
  all[place] = { secret: secrets, typed: [...new Set([...typed, ...(origin === "typed" ? names : [])])].filter((name) => !secrets.includes(name)) };
  run(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    KEY, JSON.stringify(all), Date.now(),
  );
}

/** The owner saved these variables. `before`: the text that they started from. */
export function rememberSaved(place: string, now: string, before = ""): void {
  try {
    const old = parseEnvironment(before).variables;
    rememberTyped(place, [...parseEnvironment(now).variables].filter(([name, value]) => old.get(name) !== value).map(([name]) => name), "typed");
  } catch (error) {
    // Without Switchyard's own notebook the owner can still change an app. Its values are covered by what they look like.
    console.warn("[variables] could not note what was typed:", error instanceof Error ? error.message : error);
  }
}

export type OriginOf = (place: string, name: string) => Origin | undefined;

export function originOf(names = typedNames()): OriginOf {
  const all = new Map(Object.entries(JSON.parse(names) as Names));
  // The copy of an app has the same names, and so has a container that is older than the app's settings.
  const onCards = new Set([...all.values()].flatMap(({ secret }) => secret));
  return (place, name) => (onCards.has(name) ? "secret" : all.get(place)?.typed.includes(name) ? "typed" : undefined);
}
