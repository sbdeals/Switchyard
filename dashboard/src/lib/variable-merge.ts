import { withoutManagedAppPort } from "./app-port-env";
import { appendDotenvKey, removeDotenvKey, setDotenvValue } from "./dotenv-raw";
import { ReferenceVariableError } from "./reference-environment";
import { variableValues } from "./shared-variables";

/**
 * Saving replaces all variables at once. Another tab, another person or Claude may have changed some of them
 * since the editor loaded them. Keep those changes, unless the same variable was changed here too.
 */
export function keepOutsideChanges(loaded: string, stored: string, edited: string): string {
  if (stored === loaded) return edited;
  // Switchyard itself sets PORT again with every save.
  const [before, now, here] = [loaded, stored, edited].map((text) => variableValues(withoutManagedAppPort(text)));
  const outside = Object.keys({ ...before, ...now }).filter((key) => now[key] !== before[key] && now[key] !== here[key]);
  const both = outside.find((key) => here[key] !== before[key]);
  if (both) {
    throw new ReferenceVariableError(`Nothing was saved: ${both} was changed somewhere else too. Reload the page to see its new value.`);
  }
  let text = outside.includes("PORT") ? withoutManagedAppPort(edited) : edited;
  for (const key of outside) {
    if (now[key] === undefined) text = removeDotenvKey(text, key);
    else text = here[key] === undefined ? appendDotenvKey(text, key, now[key]) : setDotenvValue(text, key, now[key]);
  }
  const result = variableValues(text);
  if (outside.some((key) => result[key] !== now[key])) {
    throw new ReferenceVariableError("Nothing was saved: the variables were changed somewhere else too. Reload the page to see them.");
  }
  return text;
}
