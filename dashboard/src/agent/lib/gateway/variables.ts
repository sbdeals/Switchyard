/** An app's variables, changed without losing what somebody else changes at the same time. */
import "server-only";
import { withoutManagedAppPort } from "../app-port-env";
import { getServiceEnvironment, saveApplicationEnvironment, saveComposeEnvironment, saveEnvironment, type Service } from "../dokploy";
import { parseVariables, removeVariable, setVariable, variableValues } from "../shared-variables";
import { Refusal } from "../core/route";
import { keepOutsideChanges } from "../variable-merge";
import { forgetWorkspace } from "./workspace";

export const typeOf = (service: Service) => (service.kind === "database" ? service.engine : service.kind);

/** Only names: the values are none of an assistant's business. PORT is Switchyard's own. */
export const variableNames = (env: string | null): string[] =>
  [...new Set(parseVariables(withoutManagedAppPort(env ?? "")).map(({ key }) => key))];

export function checkName(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Refusal(`"${name}" can't be the name of a variable. Use letters, numbers and _, like DATABASE_URL.`);
  return name;
}

export interface VariableChange { set?: Readonly<Record<string, string>>; remove?: readonly string[] }

const read = (service: Service) => getServiceEnvironment(typeOf(service), service.id);

/** `loaded`: the text that `next` was made from, to keep what somebody else changed since. */
async function save(service: Service, next: string, loaded: string): Promise<void> {
  if (service.kind === "application") await saveApplicationEnvironment(service.id, next, {}, loaded);
  else {
    const merged = keepOutsideChanges(loaded, await read(service), next);
    if (service.kind === "compose") await saveComposeEnvironment(service.id, merged);
    else await saveEnvironment(service.engine, service.id, merged);
  }
  forgetWorkspace();
}

interface Changed {
  changed: string[];
  removed: string[];
  /** All values as they were. */
  before: Readonly<Record<string, string>>;
  /** Puts back what this changed, and nothing that somebody else did meanwhile. */
  undo: () => Promise<void>;
}

/** Returns what really changed. The app has to be deployed again before it sees it. */
export async function changeVariables(service: Service, { set = {}, remove = [] }: VariableChange): Promise<Changed> {
  const loaded = await read(service);
  const before = variableValues(loaded);
  const changed = Object.keys(set).filter((name) => before[checkName(name)] !== set[name]);
  const removed = remove.filter((name) => Object.hasOwn(before, name));
  let next = loaded;
  const undo = async () => {
    const now = await read(service);
    if (now.trim() === next.trim()) return save(service, loaded, now);
    const values = variableValues(now);
    const old = [...changed.filter((name) => values[name] === set[name]), ...removed.filter((name) => !Object.hasOwn(values, name))];
    const had = old.filter((name) => Object.hasOwn(before, name));
    await changeVariables(service, { set: Object.fromEntries(had.map((name) => [name, before[name]])), remove: old.filter((name) => !had.includes(name)) });
  };
  if (!changed.length && !removed.length) return { changed, removed, before, undo };
  for (const name of changed) next = setVariable(next, name, set[name]);
  for (const name of removed) next = removeVariable(next, name);
  await save(service, next, loaded);
  return { changed, removed, before, undo };
}
