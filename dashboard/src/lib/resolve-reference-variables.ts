import { setVariable, variableValues } from "./shared-variables";
import { ReferenceVariableError } from "./reference-environment";

export interface ReferenceTarget {
  id: string;
  name: string;
  appName: string;
  /** Server-only values; generated database variables take precedence. */
  variables: Record<string, string>;
  database?: boolean;
  /** The app name behind each name that this service's own variables link to. */
  appNames?: Map<string, string>;
}

export interface ReferenceContext {
  services: ReferenceTarget[];
  project: string;
  environment: string;
  /** Names Dokploy injects into this service at deployment, never their values. */
  nativeSelfKeys?: readonly string[];
  /** The app name behind each linked name at the last save. This run adds its own. */
  appNames?: Map<string, string>;
}

const tokens = /\$\{\{([^{}\r\n]*)\}\}/g;
const list = (names: string[]) => names.length ? names.join(", ") : "(none)";

function availableServices(services: ReferenceTarget[]): string {
  const available = services.filter((service) => {
    // Suggestions must not replace the original error if an unrelated target's
    // lazy variables are unavailable. Never include values or backend errors.
    try { return Object.keys(service.variables).length > 0; }
    catch { return false; }
  }).sort((a, b) => Number(Boolean(b.database)) - Number(Boolean(a.database)));
  const names = available.slice(0, 8).map((service) => `${service.name} (${service.appName})`);
  return list(names) + (available.length > 8 ? `, and ${available.length - 8} more` : "");
}

/** Resolve only assignment values, never comments. Diagnostics contain names only. */
export function resolveReferenceVariables(source: string, context: ReferenceContext): string {
  const local = variableValues(source);
  const shared = { project: variableValues(context.project), environment: variableValues(context.environment) };
  const sharedTokens = new Map<string, string>();
  const active = new Set<string>();
  const appNames = new Map([[local, context.appNames]]);
  const scopes = new WeakMap<Record<string, string>, number>();
  let scopeCount = 0;
  let replacements = 0;
  let crossService = false;
  let cycle = false;

  function lookup(values: Record<string, string>, key: string, scope: string, literal = false, own = values): string {
    if (!Object.hasOwn(values, key)) {
      throw new ReferenceVariableError(`Unknown variable "${scope}.${key}". Available variables: ${list(Object.keys(values))}. Update the reference in Variables.`);
    }
    if (!scopes.has(values)) scopes.set(values, scopeCount++);
    if (!scopes.has(own)) scopes.set(own, scopeCount++);
    const identity = `${scopes.get(values)}\0${scopes.get(own)}\0${key}`;
    if (active.has(identity)) {
      // Dokploy performs one native pass, so purely local cycles remain literal.
      // A cycle involving a cross-service expansion is rejected below.
      cycle = true;
      return values[key];
    }
    if (active.size >= 32) {
      throw new ReferenceVariableError(`Circular or excessively nested variable reference at "${scope}.${key}". Remove the reference cycle in Variables.`);
    }
    if (literal) {
      // Dokploy will scan the materialized value again. Do not interpret a
      // credential as a reference or expose its contents in a missing-key error.
      if (values[key].includes("${{")) {
        throw new ReferenceVariableError("A database value contains reference syntax that Dokploy cannot pass literally. Use the database's encoded connection URL instead.");
      }
      return values[key];
    }
    active.add(identity);
    try { return expand(values[key], own); }
    finally { active.delete(identity); }
  }

  function expand(value: string, own: Record<string, string>): string {
    // Dokploy's broader matcher consumes malformed complete tokens too. Reject
    // those here without putting their potentially sensitive contents in errors.
    for (const match of value.matchAll(/\$\{\{(.*?)\}\}/g)) {
      if (/[{}]/.test(match[1])) {
        throw new ReferenceVariableError("Malformed variable reference. Use ${{Service.VARIABLE}} with a matching pair of braces.");
      }
    }
    return value.replace(tokens, (token, expression: string) => {
      if (++replacements > 1000) throw new ReferenceVariableError("Too many variable references. Simplify the variables before deploying.");
      // Vaults are resolved by Dokploy with its own access controls.
      if (expression.startsWith("vault.")) return token;
      // Only the destination service may materialize its sealed AI keys, in
      // their original slots. Never expand them into other variables.
      if (expression.startsWith("switchyard-ai-key:")) {
        if (own !== local || active.size) throw new ReferenceVariableError("AI keys cannot be used in variable references.");
        return token;
      }
      for (const scope of ["project", "environment"] as const) {
        if (expression.startsWith(`${scope}.`)) {
          return lookup(shared[scope], expression.slice(scope.length + 1), scope, false, own);
        }
      }
      // Dokploy's native self-reference takes precedence, including dotted keys.
      if (Object.hasOwn(own, expression)) return lookup(own, expression, "service");
      if (own === local && context.nativeSelfKeys?.includes(expression)) return token;
      const separator = expression.lastIndexOf(".");
      if (separator < 1) return lookup(own, expression, "service");
      const name = expression.slice(0, separator).trim();
      const key = expression.slice(separator + 1).trim();
      const named = (alias: string) => context.services.filter((service) =>
        [service.name, service.appName].some((own) => own.toLowerCase() === alias.toLowerCase()));
      // Railway's shared alias resolves environment overrides first. Preserve
      // existing links to a service named Shared, even if access was revoked.
      if (expression.startsWith("shared.") && !named("shared").length && !appNames.get(own)?.has("shared")) {
        const sharedKey = expression.slice("shared.".length);
        const scope = Object.hasOwn(shared.environment, sharedKey) ? "environment" : "project";
        // Keep direct shared values out of the service's stored variables.
        // Dokploy understands the explicit scope and resolves it at runtime.
        if (own === local && !active.size) sharedTokens.set(token, "${{" + scope + "." + sharedKey + "}}");
        else crossService = true;
        return lookup(shared[scope], sharedKey, scope, false, own);
      }
      let candidates = named(name);
      // Renamed since the last save, or another service got the same name.
      const remembered = appNames.get(own);
      const appName = remembered?.get(name.toLowerCase());
      if (candidates.length !== 1 && appName) candidates = named(appName);
      if (candidates.length !== 1) {
        const reason = candidates.length ? "Ambiguous" : "Unknown";
        throw new ReferenceVariableError(`${reason} service "${name}" for reference "${name}.${key}" in this project/environment. Available services: ${availableServices(context.services)}. Use a unique service appName in Variables and check service access.`);
      }
      const service = candidates[0];
      remembered?.set(name.toLowerCase(), service.appName);
      appNames.set(service.variables, service.appNames);
      crossService = true;
      return lookup(service.variables, key, service.appName, service.database);
    });
  }

  let resolved = source;
  for (const [key, value] of Object.entries(local)) {
    crossService = false;
    cycle = false;
    sharedTokens.clear();
    let result: string;
    try { result = expand(value, local); }
    catch (error) {
      if (error instanceof ReferenceVariableError) {
        throw new ReferenceVariableError(`Variable "${key}": ${error.message}`);
      }
      throw error;
    }
    if (crossService && cycle) {
      throw new ReferenceVariableError(`Circular variable reference at "${key}". Remove the reference cycle in Variables.`);
    }
    // Keep native project/environment/self values live in Dokploy, including
    // its one-pass behavior, unless this assignment depends on another service.
    if (!crossService && sharedTokens.size) result = value.replace(tokens, token => sharedTokens.get(token) ?? token);
    if ((crossService || sharedTokens.size) && result !== value) {
      try { resolved = setVariable(resolved, key, result); }
      catch { throw new ReferenceVariableError(`Variable "${key}" cannot be represented safely in Dokploy's dotenv format. Use an encoded connection URL.`); }
    }
  }
  return resolved;
}
