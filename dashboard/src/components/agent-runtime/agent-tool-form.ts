import { toolPermission, type AgentSettings } from "@/lib/agent-runtime/preferences-types";
import { getTool, validateToolInput, type ToolName, type ToolProperty } from "@/lib/agent-runtime/tools/catalog";
import { isPrivateVariable } from "@/lib/agent-runtime/tools/private-variable";
import type { TurnRequest } from "@/lib/agent-runtime/types";
import type { UnifiedContextSnapshot } from "@/lib/context-graph/types";
import { toolRedactor } from "@/lib/context-graph/redact";
import { targetService, variableNamePattern } from "./agent-composer-actions";

export type FormValues = Record<string, string>;

// Select by immutable service ID, even when two environments share a display name.
export function toolTargets(graph: UnifiedContextSnapshot, name: ToolName, field: string, app?: string) {
  const selected = targetService(graph, app);
  const refs = new Map<string, number>(), apps = new Map<string, number>();
  const normalize = (value: string) => value.trim().toLowerCase();
  for (const { serviceId, appName, name: label } of graph.services) {
    // The server accepts aliases as well as IDs. Avoid collisions across those namespaces.
    for (const ref of new Set([serviceId, appName, label].map(normalize))) refs.set(ref, (refs.get(ref) ?? 0) + 1);
    apps.set(appName, (apps.get(appName) ?? 0) + 1);
  }
  return graph.services.filter(service => {
    if (refs.get(normalize(service.serviceId)) !== 1 ||
        (graph.scope.environmentId && graph.scope.environmentId !== service.environmentId)) return false;
    if (field === "database") return service.kind === "database" && service.environmentId === selected?.environmentId;
    if (name === "connect") return service.kind !== "database";
    if (name === "restore_backup") return service.kind === "database" && !!service.engine && service.engine !== "redis";
    if (name === "make_public") return service.kind === "application";
    if (name === "add_storage") return service.kind !== "compose";
    if (name === "run_in_app") return apps.get(service.appName) === 1 && ["running", "degraded"].includes(service.health);
    return true;
  });
}

function parseField(property: ToolProperty, value: string): unknown {
  switch (property.type) {
    case "boolean": return value === "true" ? true : value === "false" ? false : undefined;
    case "number":
    case "integer": return /^-?(?:\d+\.?\d*|\.\d+)$/.test(value) ? Number(value) : undefined;
    case "array": return value.split(/\r?\n/).filter(line => line.trim());
    case "object": return JSON.parse(value);
    case "string": return value;
  }
}

// Apply the review's structural credential checks before transport. The browser
// never receives the server's list of private literals.
const redact = toolRedactor([]);

// Some individually optional fields are meaningful only in combination.
function missingInput(name: ToolName, input: Record<string, unknown>) {
  const has = (field: string) => {
    const value = input[field];
    return typeof value === "object" && value ? Object.keys(value).length > 0 : value !== undefined;
  };
  if (name === "add_stack" && has("service") !== has("port")) return "Enter both the web service and its port.";
  if (name === "set_variables" && !has("set") && !has("remove")) return "Choose variables to set or remove.";
  if (name === "restore_backup" && input.with_database === false) return "This tool restores database data. Include the database to continue.";
  if (name === "save_owner_file" && has("text") === has("copy_of")) return "Use either text or a workspace copy.";
  if (name === "tidy_owner_files" && !has("move") && !has("trash")) return "Choose files to move or trash.";
  if (name === "ask_for_access" && input.to === "folder" && !has("folder")) return "Enter a folder name.";
  if (name === "home_switch" && !has("device") && !has("room")) return "Choose a device or room.";
  if (name === "home_set" && !has("value") && !has("warmth")) return "Choose a value or warmth.";
  if (name === "films_play" && input.action === "play" && !has("film")) return "Enter a title to play.";
}

// Only the selected tool's schema contributes fields. Never include the message draft
// or echo parser errors, which may quote the text a user pasted.
export function directToolRequest(graph: UnifiedContextSnapshot, settings: AgentSettings, name: ToolName, values: FormValues):
  { request?: TurnRequest; problem?: string } {
  if (toolPermission(settings, name) === "deny" || !settings.revision) return {};
  const { properties, required } = getTool(name).input;
  const raw: Record<string, unknown> = {};
  for (const [field, property] of Object.entries(properties)) {
    const value = values[field];
    if (!value) continue;
    if ((field === "app" || field === "database") &&
        !toolTargets(graph, name, field, values.app).some(service => service.serviceId === value)) return {};
    if (field === "project" && value !== graph.scope.projectId) return {};
    if (property.type === "string" && property.maxLength && value.length > property.maxLength) {
      return { problem: "Shorten " + field + " to " + property.maxLength.toLocaleString("en-US") + " characters." };
    }
    if (field === "command" && /[^\P{C}\n\t]|[\p{Zl}\p{Zp}]/u.test(value)) return { problem: "Remove hidden characters from the command." };
    if (name === "ask_for_secret" && field === "name" && !variableNamePattern.test(value)) {
      return { problem: "Enter only a variable name. You’ll enter the value privately." };
    }
    if (name === "films_let_in" && !/^\d{6}$/.test(value.replace(/[\s-]/g, ""))) return { problem: "Enter the six-digit screen code." };
    try {
      raw[field] = parseField(property, value);
    } catch {
      return { problem: "Use a JSON object with quoted names and text values." };
    }
  }
  if (required?.some(field => !values[field]?.trim())) return {};
  let input: Record<string, unknown>;
  try {
    input = validateToolInput(name, raw);
  } catch {
    return { problem: "Check the field types and lengths." };
  }
  for (const [field, value] of Object.entries(input)) {
    const entries: [string, unknown][] = typeof value === "object" && value ? Object.entries(value) : [[field, value]];
    for (const [key, item] of entries) {
      if (typeof item === "string" && (redact(key) !== key || redact(item) !== item ||
          ((field === "set" || field === "variables") && isPrivateVariable(key, item)))) {
        return { problem: "Remove credentials. Use Request a secret to enter a private variable." };
      }
    }
  }
  const problem = missingInput(name, input);
  return problem ? { problem } : { request: { kind: "ask", tool: { name, input } } };
}
