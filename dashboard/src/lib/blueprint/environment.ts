import { withManagedAppPort } from "../app-port-env.ts";
import { buildDatabaseReferenceVariables } from "../database-reference-variables.ts";
import { storeReferenceEnvironment } from "../reference-environment.ts";
import { setVariable, variableValues } from "../shared-variables.ts";
import { databaseFields, token, type ResourceNode } from "./graph.ts";
import { invalid } from "./schema.ts";

interface VariablesContext { nodes: Map<string, ResourceNode>; values: Map<string, string> }

export interface CreatedResource {
  id: string;
  appName: string;
  variables: Record<string, string>;
}

function dotenv(entries: Record<string, string>, node: ResourceNode) {
  // Serialize each value losslessly, then verify the complete block. A quote
  // spanning assignments must never change which variables are being sent.
  const { resource } = node;
  const managed = "source" in resource && resource.source.type === "github" && resource.port && resource.env?.PORT === undefined;
  let text = Object.entries(entries).filter(([key]) => key !== "PORT" || !managed)
    .map(([key, value]) => setVariable("", key, value)).join("");
  if (managed) text = withManagedAppPort(text, resource.port!);
  const roundTrip = variableValues(text);
  if (Object.keys(roundTrip).length !== Object.keys(entries).length ||
      Object.keys(entries).some((key) => entries[key] !== roundTrip[key])) throw new Error();
  return text;
}

/**
 * Keep the source with real Dokploy appName aliases and the materialized
 * values needed by asynchronous deploys. Only reference this run's resources.
 * Neither representation may appear in the progress stream.
 */
export function environment(
  compiled: VariablesContext, id: string, created: Map<string, CreatedResource>, generate: (bytes: number) => string,
) {
  const node = compiled.nodes.get(id)!;
  const self = created.get(id)!;
  const source: Record<string, string> = {};
  const runtime: Record<string, string> = {};
  const aliases = new Map<string, string>();
  if ("source" in node.resource) {
    const port = node.resource.port;
    for (const [key, exported] of node.exports) {
      source[exported] = runtime[exported] = key === "HOST" ? self.appName
        : key === "PORT" ? String(port) : `http://${self.appName}:${port}`;
    }
  }
  let remaining = 256_000;
  for (const [key, template] of Object.entries(node.env)) {
    const references = new Map<string, string>();
    source[key] = template.replace(token, (_, expression: string) => {
      if (expression.startsWith("secret:")) return generate(Number(expression.slice(7)));
      const [from, field] = expression.split(".") as [string, string];
      if (from === "input") return compiled.values.get(field)!;
      const target = created.get(from)!;
      const name = compiled.nodes.get(from)!.exports.get(field) ?? field;
      const value = target.variables[name];
      if (typeof value !== "string") throw new Error();
      aliases.set(target.appName.toLowerCase(), target.appName);
      const ref = "${{" + target.appName + "." + name + "}}";
      references.set(ref, value);
      return ref;
    });
    // Never interpret new references assembled by concatenating user input.
    let expanded = 0;
    const resolved = source[key]!.replace(token, (ref) => {
      if (!references.has(ref)) throw new Error();
      const value = references.get(ref)!;
      if ((expanded += value.length) > 65536) throw new Error();
      return value;
    });
    remaining -= resolved.length;
    if (resolved.includes("${{") || resolved.length > 65536 || remaining < 0) throw new Error();
    runtime[key] = resolved;
  }
  self.variables = { ...runtime, ...self.variables };
  return storeReferenceEnvironment(dotenv(source, node), dotenv(runtime, node), aliases);
}

/** Exercise the same expansion and dotenv rules before any writes. Use fixed
 * stand-ins of the deployed length, without drawing entropy or persisting data. */
export function checkEnvironments(context: VariablesContext, order: string[]) {
  const simulated = new Map<string, CreatedResource>();
  const placeholder = (bytes: number) => "x".repeat(2 * bytes);
  for (const id of order) {
    const { resource, path } = context.nodes.get(id)!;
    const variables = "kind" in resource ? buildDatabaseReferenceVariables({
      engine: resource.kind, appName: id, ...databaseFields(resource),
    }, placeholder(32)) : {};
    simulated.set(id, { id, appName: id, variables });
    try { environment(context, id, simulated, placeholder); }
    catch { invalid(path + ".env", "Cannot safely expand these variables. Check size, quotes and reference syntax."); }
  }
}
