import { buildDatabaseReferenceVariables } from "../database-reference-variables.ts";
import { invalid } from "./schema.ts";
import type { Blueprint, BlueprintDatabase, BlueprintService, Position } from "./types.ts";

type Resource = BlueprintDatabase | BlueprintService;
export const token = /\$\{\{([^{}\r\n]+)\}\}/g;

export function databaseCredentials(kind: BlueprintDatabase["kind"]) {
  return kind === "mysql" || kind === "mariadb" ? ["databasePassword", "databaseRootPassword"] : ["databasePassword"];
}

export function databaseFields(db: BlueprintDatabase) {
  return {
    databaseUser: db.kind === "redis" ? null : db.databaseUser ?? "admin",
    databaseName: db.kind === "redis" || db.kind === "mongo" ? null : db.databaseName ?? db.id.replace(/-/g, "_"),
  };
}

function defaultVariable(resource: Resource) {
  if ("source" in resource) return "BASE_URL";
  switch (resource.kind) {
    case "postgres": return "DATABASE_URL";
    case "mongo": return "MONGO_URL";
    case "redis": return "REDIS_URL";
    default: return "MYSQL_URL";
  }
}

export interface ResourceNode {
  resource: Resource;
  path: string;
  env: Record<string, string>;
  // Synthetic keys live in the target env so subsequent deploys can resolve
  // them again. Setting HOST itself could break a service's listener.
  exports: Map<string, string>;
  dependencies: Set<string>;
}

function checkReference(provider: ResourceNode, variable: string, path: string) {
  if (Object.hasOwn(provider.env, variable)) return;
  const { resource } = provider;
  if ("kind" in resource) {
    const builtins = buildDatabaseReferenceVariables({ engine: resource.kind, appName: resource.id, ...databaseFields(resource) }, "");
    if (!Object.hasOwn(builtins, variable)) invalid(path, "Unknown database variable.");
    return;
  }
  if (variable !== "HOST" && (!resource.port || !["BASE_URL", "PORT"].includes(variable))) {
    invalid(path, "Unknown service variable. Declare it in the target environment.");
  }
  const exported = `SWITCHYARD_${variable}`;
  if (Object.hasOwn(provider.env, exported)) invalid(path, `The internal endpoint needs ${exported}.`);
  provider.exports.set(variable, exported);
}

// Stable Kahn ordering. Create database records first, but wire and deploy
// in actual dependency order, even for databases with custom variables.
function layers(nodes: Map<string, ResourceNode>) {
  const order: string[] = [];
  const positions: Record<string, Position> = {};
  const fixed = Array.from(nodes.values()).flatMap(({ resource }) => resource.position ? [resource.position] : []);
  let x = 0;
  while (order.length < nodes.size) {
    const ready = [...nodes].filter(([id, node]) => !positions[id] && [...node.dependencies].every((dep) => positions[dep]));
    if (!ready.length) invalid("connections", "Circular dependency between resources. Remove a wire or reference.");
    let y = 0;
    for (const [id, { resource }] of ready) {
      order.push(id);
      while (fixed.some((p) => Math.abs(p.x - x) < 300 && Math.abs(p.y - y) < 216)) y += 240;
      positions[id] = resource.position ?? { x, y };
      if (!resource.position) y += 240;
    }
    x += 380;
  }
  return { order, positions };
}

export function graph(blueprint: Blueprint) {
  const nodes = new Map<string, ResourceNode>();
  const connections = [...blueprint.connections];
  for (const collection of ["databases", "services"] as const) {
    for (const [i, resource] of blueprint[collection].entries()) {
      const path = `${collection}.${i}`;
      if (nodes.has(resource.id)) invalid(path + ".id", "Duplicate resource ID.");
      const env = { ...resource.env };
      if ("source" in resource) {
        if (resource.source.type === "github" && resource.port && env.PORT === undefined) env.PORT = String(resource.port);
        const mounts = resource.volumes?.map((v) => v.mountPath) ?? [];
        if (new Set(mounts).size !== mounts.length) invalid(path + ".volumes", "Duplicate mount path.");
      }
      nodes.set(resource.id, { resource, path, env, exports: new Map(), dependencies: new Set() });
    }
  }
  for (const [index, wire] of connections.entries()) {
    const source = nodes.get(wire.from);
    const target = nodes.get(wire.to);
    if (!source || !target) invalid(`connections.${index}`, "Unknown connection resource ID.");
    target.dependencies.add(wire.from);
    if (wire.envVar) {
      const prefix = "${{" + wire.from + ".";
      const existing = target.env[wire.envVar];
      if (existing !== undefined && !existing.includes(prefix)) {
        invalid(`connections.${index}.envVar`, "This variable does not reference the specified provider.");
      }
      target.env[wire.envVar] ??= prefix + defaultVariable(source.resource) + "}}";
    }
  }

  const inputs = new Map(blueprint.inputs.map((input) => [input.key, input]));
  let count = 0;
  for (const [id, node] of nodes) {
    for (const [key, value] of Object.entries(node.env)) {
      const path = `${node.path}.env.${key}`;
      if (value.replace(token, "").includes("${{")) invalid(path, "Malformed placeholder.");
      for (const [, expression] of value.matchAll(token)) {
        if (++count > 1000) invalid(path, "Too many placeholders.");
        if (expression!.startsWith("secret:")) {
          if (!/^secret:(?:1[6-9]|[2-9]\d|1[01]\d|12[0-8])$/.test(expression!)) invalid(path, "Use secret:16 through secret:128.");
          continue;
        }
        const [from, variable, extra] = expression!.split(".");
        if (!from || !variable || extra !== undefined) invalid(path, "Expected a resource or input reference.");
        if (from === "input") {
          if (!inputs.has(variable)) invalid(path, "Unknown input key.");
          continue;
        }
        const provider = nodes.get(from);
        if (!provider) invalid(path, "Unknown resource ID.");
        checkReference(provider, variable, path);
        node.dependencies.add(from);
        if (!connections.some((wire) => wire.from === from && wire.to === id)) {
          connections.push({ from, to: id, label: key, envVar: key });
        }
      }
    }
  }
  return { nodes, connections, inputs, ...layers(nodes) };
}
